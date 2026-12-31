import { existsSync } from 'node:fs';
import { ChapterPipeline, NO_WORK } from '../../engine/facade.js';
import { PAGE_LINK_WAITING, isDoneMarker, isWaitingMarker } from '../../engine/facade.js';
import type { PipelineWorkId } from '../../engine/facade.js';
import { composeFileName } from './filenames.js';
import { findImageFile, getImageStreamExt, saveImageStreamToFile } from './image-files.js';
import { ModuleImageDownloader, type OutboundPolicy } from '../../engine/facade.js';
import { failureCauseOf, isStorageError } from '../../engine/facade.js';
import type { JobFailureCause } from '@fmd/contract';
import type {
  CancelToken,
  ChapterModuleHooks,
  ImageDownloader,
  ImageWorkerPool,
  SiteLimiter,
  TaskWriter,
} from './types.js';

/** §5.8 + §7.1 boundary: engine-harvested links may be host-removed
 * (uData.pas:64 — isRemoveHostFromChapterLinks defaults True, so
 * /api/info and the page links the module writes are origin-relative).
 * The runner is the fetch boundary — resolve every link it dispatches
 * or downloads against the chapter's absolute base (the manga URL).
 * Absolute links pass through; '' stays '' (FMD2 empty-link semantics). */
function resolveUrl(link: string, base: string): string {
  if (link === '' || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(link)) {
    return link;
  }
  try {
    return new URL(link, base).href;
  } catch {
    return link;
  }
}

/**
 * The §7.1 chapter pipeline (DESIGN.md; FMD2 `TTaskThread.Execute`,
 * uDownloadsManager.pas:975-1340): TaskStart? → GetPageNumber (module
 * sets TASK.PageNumber + PageLinks[]) → host iterates WorkId honoring
 * 'W'/'D' markers (CS_GETPAGELINK resolves waiting slots via
 * GetImageURL; CS_DOWNLOAD downloads the rest) → per image:
 * BeforeDownloadImage → HTTP download (AcceptImage set; per-site
 * limiter; per-image retry budget) → SaveImage/default writer → file
 * write → AfterImageSaved(FILENAME). Assembly keeps module FileNames[]
 * order (workId-aligned savedFiles). Cancellation: the job flag →
 * HTTP.Terminated semantics (in-flight aborts, queued limiter waiters
 * and pool items fail fast, §4). 'W'/'D' markers persist through the
 * injectable persistMarkers hook — the resume contract.
 */

export type DownloadChapterState = 'done' | 'cancelled' | 'failed';

export interface DownloadChapterFailure {
  readonly workId: number;
  readonly reason: string;
  /** Where this image's failure came from (set at the source). */
  readonly cause: JobFailureCause;
}

export interface DownloadChapterResult {
  readonly state: DownloadChapterState;
  /** PageLinks marked 'D' (downloaded or resumed from disk). */
  readonly done: number;
  readonly total: number;
  /** Saved paths aligned to WorkId / FileNames[] order ('' = missing). */
  readonly savedFiles: readonly string[];
  readonly failures: readonly DownloadChapterFailure[];
  readonly reason?: string;
  /**
   * Where a `failed` chapter's failure came from (set at the source):
   * the chapter-level reason's cause, else the first image failure's.
   */
  readonly cause?: JobFailureCause;
}

export interface DownloadChapterOptions {
  readonly moduleId: string;
  readonly mangaUrl: string;
  readonly chapterLink: string;
  readonly chapterName?: string;
  /** Chapter working dir (PATH for SaveImage). */
  readonly workDir: string;
  /** The custom-rename template ('' = '%FILENAME%', :1112-1114). */
  readonly customFileNameTemplate?: string;
  /** CurrentMaxFileNameLength (0 = no limit, D5). */
  readonly maxFileNameLength?: number;
  /** MaxThreadPerTaskLimit (FMD2 default 1; pool bound). */
  readonly maxThreadPerTaskLimit?: number;
  /** DynamicPageLink: skip the pagelink phase (re-resolve every run). */
  readonly dynamicPageLink?: boolean;
  /** Persisted 'W'/'D' markers loaded from the previous attempt. */
  readonly resumeMarkers?: readonly string[];
  /** Called whenever a marker changes (persist the resume contract). */
  readonly persistMarkers?: (pageLinks: readonly string[]) => void;
  /**
   * Downloads parity: called after each NEWLY downloaded image is
   * saved (workId + byte length) — the lane's transfer-rate source.
   */
  readonly onImageSaved?: (workId: number, byteLength: number) => void;
  /** Extra request headers (module-set, e.g. Referer). */
  readonly extraHeaders?: Readonly<Record<string, string>>;
  /** Downloader override (tests); default ModuleImageDownloader. */
  readonly downloader?: ImageDownloader;
  /**
   * The module's outbound policy for page images (allow-list + proxy).
   * Absent = loopback-only, direct (the downloader's fail-closed default).
   */
  readonly outbound?: OutboundPolicy;
  /** Per-image retry budget (transport/5xx). */
  readonly imageRetryBudget?: number;
}

export interface DownloadChapterDeps {
  readonly module: ChapterModuleHooks;
  readonly pool: ImageWorkerPool;
  readonly limiter: SiteLimiter;
}

export class JobCancelToken implements CancelToken {
  private flag = false;
  private why: string | undefined;
  private readonly controller = new AbortController();

  get cancelled(): boolean {
    return this.flag;
  }

  get reason(): string | undefined {
    return this.why;
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  cancel(reason?: string): void {
    if (!this.flag) {
      this.flag = true;
      this.why = reason ?? 'cancelled';
      this.controller.abort(new Error(this.why));
    }
  }
}

export class DownloadChapterRunner {
  readonly cancelToken = new JobCancelToken();
  private readonly downloader: ImageDownloader;
  private readonly maxThreads: number;

  constructor(
    private readonly deps: DownloadChapterDeps,
    private readonly options: DownloadChapterOptions,
  ) {
    this.maxThreads = Math.max(1, Math.trunc(options.maxThreadPerTaskLimit ?? 1));
    this.downloader =
      options.downloader ??
      new ModuleImageDownloader({
        limiter: deps.limiter,
        cancel: this.cancelToken,
        ...(options.imageRetryBudget !== undefined
          ? { retryCount: options.imageRetryBudget }
          : {}),
        ...(options.extraHeaders !== undefined ? { extraHeaders: options.extraHeaders } : {}),
        ...(options.outbound !== undefined ? { outbound: options.outbound } : {}),
      });
  }

  /** §4 cancellation: job flag → in-flight aborts + queued fail fast,
   * and (F10) INTO the engine: the module hooks stop issuing requests. */
  cancel(reason?: string): void {
    this.cancelToken.cancel(reason);
    this.deps.limiter.cancelAll();
    this.deps.module.cancel?.(reason);
  }

  /** The cause of a hook that returned false (module_error unless the
   * engine says its last hop was the origin's fault). */
  private hookFalseCause(): JobFailureCause {
    return this.deps.module.lastFailureCause?.() ?? 'module_error';
  }

  /** A false hook's error text: a `policy` refusal says so, rather than
   * leaving the reason in the server log only (v0.6.0 audit P3). */
  private hookFalseError(base: string): string {
    if (this.hookFalseCause() === 'policy') {
      return `${base}: a request was refused by this server's outbound policy ` +
        '(FMD_HTTP_ALLOW_HOSTS / private-address guard / proxy) — the server log names the host';
    }
    // [plain-errors] the last hop's own words (DNS / connect / proxy text,
    // or the real error status) — "GetPageNumber failed" alone left the
    // reason in the availability record only (lens L-08).
    const detail = this.deps.module.lastFailureDetail?.();
    return detail === undefined || detail === '' ? base : `${base}: ${detail}`;
  }

  /** The "no pages" error text: when the engine saw the chapter page's
   * hop fail, say what the site answered (an anti-bot challenge, a 404),
   * not only that the module listed nothing (1.0 battery API-01, DSK-03). */
  private noPagesError(cause: JobFailureCause): string {
    const base = 'GetPageNumber produced no pages';
    if (cause === 'module_error') {
      return base;
    }
    if (cause === 'policy') {
      return this.hookFalseError(base);
    }
    const detail = this.deps.module.lastFailureDetail?.() ?? '';
    if (cause === 'antibot') {
      const status = detail === '' ? '' : ` (${detail})`;
      return `${base}: the site answered with an anti-bot challenge page${status}, not the chapter`;
    }
    if (/^HTTP (?:404|410)\b/.test(detail)) {
      return `${base}: the site answered ${detail} — the chapter may have been removed; open the chapter link to check`;
    }
    return detail === '' ? base : `${base}: ${detail}`;
  }

  async run(): Promise<DownloadChapterResult> {
    const pipeline = new ChapterPipeline();
    const failures: DownloadChapterFailure[] = [];
    const savedFiles: string[] = [];
    const writer: TaskWriter = {
      pageLinks: [],
      pageContainerLinks: [],
      fileNames: [],
      pageNumber: 0,
      link: this.options.chapterLink,
    };
    const persist = (): void => {
      this.options.persistMarkers?.(pipeline.pageLinks);
    };
    const cancelledResult = (reason: string): DownloadChapterResult => {
      persist();
      return this.result(pipeline, savedFiles, failures, 'cancelled', reason);
    };

    // 1. TaskStart? (DoTaskStart; optional handler)
    if (this.deps.module.taskStart !== undefined) {
      const started = await this.deps.module.taskStart(writer);
      if (!started) {
        return this.result(pipeline, savedFiles, failures, 'failed', this.hookFalseError('TaskStart returned false'), this.hookFalseCause());
      }
      if (this.cancelToken.cancelled) {
        return cancelledResult(this.cancelToken.reason ?? 'cancelled');
      }
    }

    // 2. GetPageNumber — module sets TASK.PageNumber + PageLinks[]
    const chapterUrl = resolveUrl(this.options.chapterLink, this.options.mangaUrl);
    const gotPages = await this.deps.module.getPageNumber(writer, chapterUrl);
    if (!gotPages) {
      return this.result(pipeline, savedFiles, failures, 'failed', this.hookFalseError('GetPageNumber failed'), this.hookFalseCause());
    }
    if (!pipeline.prepareFromPageNumber(writer.pageLinks, writer.pageNumber)) {
      // GetPageNumber returned true over a clean hop and listed nothing:
      // the module's parser found no pages (module_error) — unless the
      // engine saw the hop fail.
      const cause = this.deps.module.lastFailureCause?.() ?? 'module_error';
      return this.result(pipeline, savedFiles, failures, 'failed', this.noPagesError(cause), cause);
    }
    // PageNumber := PageLinks.Count (:1196-1198) + container-link adoption
    pipeline.pageNumber = pipeline.pageLinks.length;
    for (const containerLink of writer.pageContainerLinks) {
      pipeline.pageContainerLinks.push(containerLink.trim());
    }

    // 3. resume: overlay persisted 'D' markers, then CheckForExists
    //    (:1040-1063 — files on disk are the truth)
    const markers = this.options.resumeMarkers;
    if (markers !== undefined) {
      const shared = Math.min(markers.length, pipeline.pageLinks.length);
      for (let i = 0; i < shared; i += 1) {
        if (markers[i] === 'D') {
          pipeline.pageLinks[i] = 'D';
        }
      }
    }
    const fileNameFor = (workId: number): string =>
      composeFileName(
        workId,
        writer.fileNames,
        pipeline.pageNumber,
        this.options.customFileNameTemplate ?? '',
        this.options.maxFileNameLength ?? 0,
      );
    pipeline.reconcileWithFiles(
      (workId) => findImageFile(this.options.workDir, fileNameFor(workId)) !== '',
      this.options.dynamicPageLink ?? false,
    );
    // assembly completeness: every already-done slot contributes its
    // on-disk file (the Compress phase packs the whole chapter,
    // uDownloadsManager.pas:552+ FindImageFile-based file list)
    for (let workId = 0; workId < pipeline.pageLinks.length; workId += 1) {
      if (isDoneMarker(pipeline.pageLinks[workId] ?? '')) {
        const existing = findImageFile(this.options.workDir, fileNameFor(workId));
        if (existing !== '') {
          savedFiles[workId] = existing;
        }
      }
    }

    // The page list is known: publish it (markers + progress) before any
    // image hop, so an attempt never sits at "prepare 0/0" while it works
    // through its pages.
    persist();

    // 4. CS_GETPAGELINK phase (:1230-1250) — resolve waiting slots
    pipeline.beginPhase();
    let unresolvedCause: JobFailureCause | undefined;
    if (!this.options.dynamicPageLink && pipeline.needsPagelinkPhase()) {
      const pagelinkCauses = new Map<number, JobFailureCause>();
      const pagelinkIds = this.drain(() => pipeline.nextPagelinkWork());
      const poolFailures = await this.deps.pool.run(
        pagelinkIds,
        this.maxThreads,
        async (workId) => {
          if (this.cancelToken.cancelled) {
            return;
          }
          const resolved = await this.deps.module.getImageURL(
            writer,
            workId,
            chapterUrl,
          );
          if (resolved) {
            pipeline.applyPagelink(workId, writer.pageLinks[workId] ?? '');
          } else {
            pagelinkCauses.set(workId, this.hookFalseCause());
          }
          persist();
        },
        () => this.cancelToken.cancelled,
      );
      failures.push(...poolFailures.map((f) => ({
        workId: f.workId,
        reason: `getImageURL: ${f.error}`,
        cause: f.cause ?? 'module_error',
      })));
      // A slot GetImageURL could not resolve (returned false) stays 'W'
      // (resume contract, not an image failure); its typed cause is the
      // chapter's cause if nothing else fails.
      unresolvedCause = pagelinkCauses.values().next().value;
      if (this.cancelToken.cancelled) {
        return cancelledResult(this.cancelToken.reason ?? 'cancelled');
      }
    }

    // 5. CS_DOWNLOAD phase (:1268-1296 — `WorkCounter := 0; DownCounter := 0`
    //    at the phase transition) — per image:
    //    BeforeDownloadImage → HTTP download → SaveImage → file →
    //    AfterImageSaved
    pipeline.beginPhase();
    const downloadIds = this.drain(() => pipeline.nextDownloadWork());
    const poolFailures = await this.deps.pool.run(
      downloadIds,
      this.maxThreads,
      (workId) => this.processImage(pipeline, fileNameFor(workId), savedFiles, failures, workId, chapterUrl),
      () => this.cancelToken.cancelled,
    );
    failures.push(...poolFailures.map((f) => ({ workId: f.workId, reason: f.error, cause: f.cause ?? 'engine' })));
    persist();

    // 6. verdict (CheckForFinish :1067-1111)
    if (pipeline.isFinished()) {
      return this.result(pipeline, savedFiles, failures, 'done', undefined);
    }
    if (this.cancelToken.cancelled) {
      return cancelledResult(this.cancelToken.reason ?? 'cancelled');
    }
    return this.result(
      pipeline,
      savedFiles,
      failures,
      'failed',
      'not all images downloaded',
      // no image failed, yet slots stayed unresolved ('W'): the module
      // never produced their URLs
      failures.length === 0 ? (unresolvedCause ?? 'module_error') : undefined,
    );
  }

  /** One DownloadImage attempt (uDownloadsManager.pas:334-412, async). */
  private async processImage(
    pipeline: ChapterPipeline,
    fileName: string,
    savedFiles: string[],
    failures: DownloadChapterFailure[],
    workId: number,
    chapterUrl: string,
  ): Promise<void> {
    const fail = (reason: string, cause: JobFailureCause): void => {
      failures.push({ workId, reason, cause });
      // a heartbeat: a run whose images fail still moves its progress row
      this.options.persistMarkers?.(pipeline.pageLinks);
    };

    // :351-359 — the marker short-circuits
    const workUrl = pipeline.workUrl(workId);
    if (workUrl === '') {
      pipeline.pageLinks[workId] = PAGE_LINK_WAITING;
      return;
    }
    if (isWaitingMarker(workUrl)) {
      return; // unresolved pagelink — failed slot (chapter finishes not done)
    }
    if (isDoneMarker(workUrl)) {
      return;
    }
    if (this.cancelToken.cancelled) {
      return; // queued-but-unstarted → fail fast (§4)
    }

    const url = resolveUrl(pipeline.effectiveUrl(workId), chapterUrl);

    // resume probe — FindImageFile (the image already on disk)
    const existing = findImageFile(this.options.workDir, fileName);
    if (existing !== '') {
      pipeline.markDone(workId);
      savedFiles[workId] = existing;
      this.options.persistMarkers?.(pipeline.pageLinks);
      return;
    }

    try {
      // :370-371 — OnBeforeDownloadImage (URL rewrite via the seam return;
      // module HTTP side effects — FanFox's Referer — ride the header map)
      const hooked = await this.deps.module.beforeDownloadImage?.(workId, url);
      if (this.cancelToken.cancelled) {
        return;
      }
      const targetUrl = hooked?.url !== undefined && hooked.url !== '' ? hooked.url : url;

      // :373-378 — HTTP.GET (AcceptImage + limiter + retry inside)
      const fetched = await this.downloader.download(targetUrl, hooked?.headers);
      if (fetched.cancelled) {
        return; // §4 aborted in-flight
      }
      if (!fetched.ok || fetched.bytes.length === 0) {
        fail(
          fetched.error !== undefined && fetched.error !== ''
            ? `download failed (${fetched.status}: ${fetched.error})`
            : `download failed (${fetched.status})`,
          // set at the source: an anti-bot page, our own outbound policy
          // refusing the hop (a configuration fix — the same `policy` a
          // refused module hop carries), or the origin (transport /
          // status / empty body)
          fetched.antiBot === true ? 'antibot' : fetched.refused === true ? 'policy' : 'network',
        );
        return;
      }

      // :382-392 — OnSaveImage, else SaveImageStreamToFile. The default
      // writer names the file from the bytes (GetImageStreamExt); bytes
      // that match no image format fail here with that reason (FMD2:
      // an empty FileExt → empty Result, uBaseUnit.pas:2440-2443).
      if (this.deps.module.saveImage === undefined && getImageStreamExt(fetched.bytes) === '') {
        fail(
          `not an image: the response (${fetched.contentType === '' ? 'no content-type' : fetched.contentType}, ` +
            `${String(fetched.bytes.length)} bytes) matches no image format fmd-web saves (jpg/png/webp/gif/bmp/tif/avif)`,
          'network',
        );
        return;
      }
      const savedPath =
        (await this.deps.module.saveImage?.(this.options.workDir, fileName, {
          bytes: fetched.bytes,
          contentType: fetched.contentType,
        })) ?? saveImageStreamToFile(this.options.workDir, fileName, fetched.bytes);
      if (savedPath === '') {
        fail('save failed', 'storage');
        return;
      }
      // :403-404 — FileExists(savedFilename) re-check
      if (!existsSync(savedPath)) {
        fail('saved file missing', 'storage');
        return;
      }

      // :406-410 — PageLinks[WorkId] := 'D', then OnAfterImageSaved
      pipeline.markDone(workId);
      savedFiles[workId] = savedPath;
      this.options.persistMarkers?.(pipeline.pageLinks);
      // Downloads parity: per-image byte tick — the lane's transfer-rate
      // meter feeds on these (NEW downloads only; resumed-from-disk
      // images transfer nothing).
      this.options.onImageSaved?.(workId, fetched.bytes.length);
      const after = await this.deps.module.afterImageSaved?.(savedPath);
      if (after === false) {
        fail('afterImageSaved returned false', 'module_error');
      }
    } catch (error) {
      fail(
        error instanceof Error ? error.message : String(error),
        failureCauseOf(error) ?? (isStorageError(error) ? 'storage' : 'engine'),
      );
    }
  }

  private drain(next: () => PipelineWorkId): PipelineWorkId[] {
    const ids: PipelineWorkId[] = [];
    for (;;) {
      const id = next();
      if (id === NO_WORK) {
        return ids;
      }
      ids.push(id);
    }
  }

  private result(
    pipeline: ChapterPipeline,
    savedFiles: string[],
    failures: DownloadChapterFailure[],
    state: DownloadChapterState,
    reason: string | undefined,
    cause?: JobFailureCause,
  ): DownloadChapterResult {
    const done = pipeline.pageLinks.filter((marker) => isDoneMarker(marker)).length;
    for (let i = 0; i < pipeline.pageLinks.length; i += 1) {
      // sparse-array holes (parallel completion order) assemble as ''
      if (savedFiles[i] === undefined) {
        savedFiles[i] = '';
      }
    }
    return {
      state,
      done,
      total: pipeline.pageLinks.length,
      savedFiles,
      failures,
      ...(reason !== undefined ? { reason } : {}),
      ...(state === 'failed'
        ? ((): { cause?: JobFailureCause } => {
            const typed = cause ?? failures[0]?.cause;
            return typed !== undefined ? { cause: typed } : {};
          })()
        : {}),
    };
  }
}
