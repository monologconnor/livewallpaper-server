// 视频封面生成：调用系统 ffmpeg 截取一帧，落盘成 `<DATA_DIR>/covers/<id>.jpg`。
//
// 设计要点：
//   - 串行队列（并发 1）：ffmpeg 解码吃 CPU 与磁盘 IO，NAS 上并发跑容易把库盘打满；
//   - 后台执行：入队后立刻返回，不阻塞 /api 响应，生成完了再回调 Api 更新内存索引；
//   - 原子写：先输出 `<id>.part.jpg`，成功且体积达标后 rename 覆盖；
//   - 失败重试一次：第一次 `-ss 1`（跳过片头黑帧），失败后用 `-ss 0` 再来一次
//     （同时覆盖时长 < 1s 的短视频）；
//   - 已存在且 > 1KB 的封面直接跳过，进程重启不会重做。

import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';

/** 封面 id 必须是 16 位小写十六进制（与 Wallpaper.id 一致），同时用于防目录穿越 */
export const COVER_ID_RE = /^[0-9a-f]{16}$/;
/** 小于这个体积的封面视为坏文件（ffmpeg 失败时可能留下 0 字节） */
export const MIN_COVER_BYTES = 1024;
/** ffmpeg 可执行文件路径，容器/系统里 ffmpeg 不在 PATH 时用 FFMPEG_PATH 指定 */
export const FFMPEG_PATH = process.env.FFMPEG_PATH || 'ffmpeg';
/** 单个 ffmpeg 进程的超时：卡住的损坏文件不能把队列堵死 */
const FFMPEG_TIMEOUT_MS = 30_000;
/** stat 已存在封面的并发上限 */
const STAT_CONCURRENCY = 64;

/** Wallpaper.cover 的标准结构（只有视频且有封面文件时才会返回） */
export function coverSummary(id) {
  return { url: `/covers/${id}`, mime: 'image/jpeg' };
}

/** stderr 只保留首行，避免把整段 ffmpeg 输出灌进日志 */
function firstLine(text) {
  return String(text || '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)[0] || '';
}

/**
 * 串行封面生成队列。
 *
 * @example
 * const queue = new CoverQueue({ coversDir, onGenerated: (id) => refresh(id) });
 * await queue.init();
 * queue.enqueueMany([{ id, input: '/wallpapers/a.mp4' }]);
 */
export class CoverQueue {
  /**
   * @param {{coversDir:string, warn?:(msg:string)=>void, log?:(msg:string)=>void, ffmpegPath?:string, onGenerated?:(id:string)=>void}} options
   */
  constructor({ coversDir, warn = console.warn, log = console.log, ffmpegPath = FFMPEG_PATH, onGenerated = null }) {
    this.coversDir = coversDir;
    this.warn = warn;
    this.log = log;
    this.ffmpegPath = ffmpegPath;
    this.onGenerated = onGenerated;

    /** @type {{id:string, input:string, relPath?:string}[]} */
    this.queue = [];
    /** 已在队列里（避免同一 id 被重复入队） */
    this._queued = new Set();
    /** 队列是否正在消费 */
    this._running = false;
    /** 队列跑空时通知 `idle()` 的等待者 */
    this._idleWaiters = [];
    this.stats = { enqueued: 0, generated: 0, skipped: 0, failed: 0 };
    /** R33b：profile 删除时释放队列（不再接收新任务，杀掉进行中的 ffmpeg） */
    this._disposed = false;
    /** 当前 ffmpeg 子进程（dispose 时用于终止） */
    this._child = null;
  }

  /**
   * R33b：释放该队列（删除 profile 时调用）。
   * 清空待处理队列、终止进行中的 ffmpeg，并等待当前消费者退出；之后 enqueueMany 直接忽略。
   */
  async dispose() {
    this._disposed = true;
    this.queue.length = 0;
    this._queued.clear();
    if (this._child) {
      try {
        this._child.kill('SIGKILL');
      } catch {
        // 进程可能已退出
      }
    }
    await this.idle();
  }

  /** 创建封面目录（顺手清掉上次进程留下的半截 `.part.jpg`） */
  async init() {
    await fsp.mkdir(this.coversDir, { recursive: true });
    let entries = [];
    try {
      entries = await fsp.readdir(this.coversDir);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    for (const name of entries) {
      if (
        name.endsWith('.part.jpg') &&
        COVER_ID_RE.test(name.slice(0, -'.part.jpg'.length))
      ) {
        await fsp.rm(path.join(this.coversDir, name), { force: true }).catch(() => {});
      }
    }
  }

  /** 封面文件绝对路径 */
  coverPath(id) {
    return path.join(this.coversDir, `${id}.jpg`);
  }

  /** 临时文件路径：rename 前 ffmpeg 只写这里，避免客户端读到半截 JPEG */
  partPath(id) {
    return path.join(this.coversDir, `${id}.part.jpg`);
  }

  /** 封面是否存在且体积达标 */
  async hasCover(id) {
    if (!COVER_ID_RE.test(id)) return false;
    try {
      const stat = await fsp.stat(this.coverPath(id));
      return stat.isFile() && stat.size > MIN_COVER_BYTES;
    } catch {
      return false;
    }
  }

  /**
   * 列出磁盘上已有（且体积达标）的封面 id。
   * 扫描时用它一次性给索引补 cover 字段，比逐个 wallpaper 判存在少很多 syscall。
   * @returns {Promise<Set<string>>}
   */
  async readCoverIds() {
    let entries;
    try {
      entries = await fsp.readdir(this.coversDir);
    } catch (err) {
      if (err.code === 'ENOENT') return new Set();
      throw err;
    }
    const names = entries.filter((name) => name.endsWith('.jpg') && COVER_ID_RE.test(name.slice(0, -4)));
    const ids = new Set();
    for (let i = 0; i < names.length; i += STAT_CONCURRENCY) {
      const chunk = names.slice(i, i + STAT_CONCURRENCY);
      const results = await Promise.all(
        chunk.map(async (name) => {
          try {
            const stat = await fsp.stat(path.join(this.coversDir, name));
            return stat.isFile() && stat.size > MIN_COVER_BYTES ? name.slice(0, -4) : null;
          } catch {
            return null;
          }
        }),
      );
      for (const id of results) if (id) ids.add(id);
    }
    return ids;
  }

  /** 队列里待处理 + 正在执行的数量 */
  get pending() {
    return this.queue.length + (this._running ? 1 : 0);
  }

  /**
   * 批量入队；非法 id 与重复 id 会被丢弃。
   * @param {{id:string, input:string, relPath?:string}[]} jobs
   * @returns {number} 真正入队的数量
   */
  enqueueMany(jobs) {
    if (this._disposed) return 0;
    let count = 0;
    for (const job of Array.isArray(jobs) ? jobs : []) {
      if (!job || !COVER_ID_RE.test(String(job.id || '')) || !job.input) continue;
      if (this._queued.has(job.id)) continue;
      this._queued.add(job.id);
      this.queue.push({ id: job.id, input: String(job.input), relPath: job.relPath ? String(job.relPath) : '' });
      this.stats.enqueued += 1;
      count += 1;
    }
    if (count > 0) this._schedule();
    return count;
  }

  /** 等当前队列与执行中的任务全部结束（测试与关停用） */
  idle() {
    if (!this._running && this.queue.length === 0) return Promise.resolve();
    return new Promise((resolve) => this._idleWaiters.push(resolve));
  }

  _schedule() {
    if (this._running) return;
    this._running = true;
    this._drain()
      .catch((err) => this.warn(`[covers] 队列异常结束：${err.message}`))
      .finally(() => {
        this._running = false;
        const waiters = this._idleWaiters;
        this._idleWaiters = [];
        for (const resolve of waiters) resolve();
      });
  }

  /** 单消费者循环：队列空则退出 */
  async _drain() {
    const startedAt = Date.now();
    const before = { ...this.stats };
    let processed = 0;

    while (this.queue.length > 0 && !this._disposed) {
      const job = this.queue.shift();
      this._queued.delete(job.id);
      processed += 1;
      try {
        if (await this.hasCover(job.id)) {
          this.stats.skipped += 1;
          continue;
        }
        if (await this._generate(job)) {
          this.stats.generated += 1;
          if (!this._disposed && typeof this.onGenerated === 'function') {
            try {
              this.onGenerated(job.id);
            } catch (err) {
              this.warn(`[covers] 封面回调失败 ${job.id}：${err.message}`);
            }
          }
        } else {
          this.stats.failed += 1;
        }
      } catch (err) {
        this.stats.failed += 1;
        this.warn(`[covers] 生成封面失败 ${job.relPath || job.id}：${err.message}`);
      }

      if (processed % 25 === 0 && this.queue.length > 0) {
        this.log(
          `[covers] 进度 ${processed}，剩余 ${this.queue.length}（已生成 ${this.stats.generated - before.generated}）`,
        );
      }
    }

    if (processed > 0) {
      this.log(
        `[covers] 本轮结束：生成 ${this.stats.generated - before.generated}，跳过 ${this.stats.skipped - before.skipped}，` +
          `失败 ${this.stats.failed - before.failed}，耗时 ${Date.now() - startedAt}ms`,
      );
    }
  }

  /**
   * 生成单个封面；两次尝试都失败返回 false（只 warn，不影响其它任务）。
   * @param {{id:string, input:string, relPath?:string}} job
   */
  async _generate(job) {
    const output = this.coverPath(job.id);
    const part = this.partPath(job.id);
    // 第一次 -ss 1 跳过片头；第二次 -ss 0 兜底时长 < 1s 的视频
    const seekPoints = [1, 0];

    for (let attempt = 0; attempt < seekPoints.length; attempt += 1) {
      if (this._disposed) return false;
      const seek = seekPoints[attempt];
      const args = [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-ss',
        String(seek),
        '-i',
        job.input,
        '-frames:v',
        '1',
        '-vf',
        'scale=640:-2',
        '-q:v',
        '4',
        part,
      ];

      await fsp.rm(part, { force: true }).catch(() => {});
      const result = await this._runFfmpeg(args);
      if (result.code === 0) {
        let stat = null;
        try {
          stat = await fsp.stat(part);
        } catch {
          stat = null;
        }
        if (stat && stat.isFile() && stat.size > MIN_COVER_BYTES) {
          if (this._disposed) return false;
          await fsp.rename(part, output);
          return true;
        }
        this.warn(
          `[covers] ffmpeg 输出无效（${stat ? `${stat.size}B` : '文件不存在'}）${job.relPath || job.id}（-ss ${seek}），准备重试`,
        );
      } else {
        this.warn(
          `[covers] ffmpeg 第 ${attempt + 1} 次失败（-ss ${seek}）${job.relPath || job.id}：${firstLine(result.stderr) || `退出码 ${result.code}`}`,
        );
      }
    }

    await fsp.rm(part, { force: true }).catch(() => {});
    return false;
  }

  /**
   * 跑一次 ffmpeg，收集 stderr；超时直接 SIGKILL。
   * @returns {Promise<{code:number, stderr:string}>}
   */
  _runFfmpeg(args) {
    return new Promise((resolve) => {
      let child;
      try {
        child = spawn(this.ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
      } catch (err) {
        resolve({ code: -1, stderr: err.message });
        return;
      }
      let stderr = '';
      let settled = false;
      this._child = child;
      const finish = (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this._child === child) this._child = null;
        resolve({ code, stderr });
      };
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        finish(-2);
      }, FFMPEG_TIMEOUT_MS);
      // unref：超时计时器不阻止进程退出（服务 shutdown 时无需等它）
      if (typeof timer.unref === 'function') timer.unref();

      child.stderr.on('data', (chunk) => {
        if (stderr.length < 8192) stderr += chunk.toString();
      });
      child.on('error', (err) => finish(-1));
      child.on('close', (code) => finish(Number.isInteger(code) ? code : -1));
    });
  }
}
