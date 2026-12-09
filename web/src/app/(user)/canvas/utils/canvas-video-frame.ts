"use client";

import { downloadRemoteMedia } from "@/services/file-storage";
import { getProxyUrl } from "@/services/image-storage";

export type VideoFramePosition = "first" | "last" | "current";
export type CapturedVideoFrame = { blob: Blob; time: number };

const CLEAREST_WINDOW_SECONDS = 0.5;
const CLEAREST_STEP_SECONDS = 0.1;
const CLEAREST_MAX_CANDIDATES = 6;
const CLEAREST_PROBE_MAX_WIDTH = 256;
const CAPTURE_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 300_000;

export async function captureVideoFrame(
    source: string,
    position: VideoFramePosition,
    currentTime: number,
    signal?: AbortSignal,
    options?: { pickClearest?: boolean },
): Promise<CapturedVideoFrame> {
    if (!source) throw new Error("视频没有可读取的媒体来源");
    signal?.throwIfAborted();
    const pickClearest = Boolean(options?.pickClearest);
    const withTimeout = (ms: number) => AbortSignal.any([AbortSignal.timeout(ms), ...(signal ? [signal] : [])]);
    const capture = (url: string) => captureFrameDirect(url, position, currentTime, withTimeout(CAPTURE_TIMEOUT_MS), pickClearest);
    try {
        try {
            return await capture(source);
        } catch (error) {
            signal?.throwIfAborted();
            if (error instanceof RangeError || getProxyUrl(source) === source) throw error;

            const localUrl = URL.createObjectURL(await downloadRemoteMedia(source, { signal: withTimeout(DOWNLOAD_TIMEOUT_MS) }));
            try {
                return await capture(localUrl);
            } finally {
                URL.revokeObjectURL(localUrl);
            }
        }
    } catch (error) {
        if (!signal?.aborted && error instanceof DOMException && error.name === "TimeoutError") throw new Error("读取视频画面超时");
        throw error;
    }
}

async function captureFrameDirect(source: string, position: VideoFramePosition, currentTime: number, signal: AbortSignal, pickClearest: boolean): Promise<CapturedVideoFrame> {
    signal.throwIfAborted();
    const video = document.createElement("video");
    video.crossOrigin = "anonymous";
    video.muted = true;
    video.playsInline = true;
    video.preload = "auto";
    try {
        const metadataLoaded = waitForVideo(video, "loadedmetadata", signal);
        video.src = source;
        video.load();

        await metadataLoaded;
        if (!Number.isFinite(video.duration) || video.duration <= 0) throw new Error("视频时长无效，暂未取得画面");
        if (position === "current" && (!Number.isFinite(currentTime) || currentTime < 0 || currentTime > video.duration)) throw new RangeError(`截帧时间须在 0 到 ${video.duration} 秒之间，收到 ${currentTime} 秒`);
        const endTime = Math.max(0, video.duration - 0.001);
        const targetTime = position === "first" ? 0 : position === "last" ? endTime : Math.min(currentTime, endTime);
        let resultTime = targetTime;

        const candidates = pickClearest ? buildCandidateTimes(position, targetTime, endTime) : [];
        if (candidates.length > 1) {
            resultTime = await pickClearestTime(video, candidates, targetTime, signal);
        } else {
            await seekVideo(video, candidates[0] ?? targetTime, signal);
            if (candidates.length === 1) resultTime = candidates[0];
        }

        signal.throwIfAborted();
        if (!video.videoWidth || !video.videoHeight) throw new Error("视频画面解码失败");
        const canvas = document.createElement("canvas");
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        const context = canvas.getContext("2d");
        if (!context) throw new Error("视频画面解码失败");
        context.drawImage(video, 0, 0);
        const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob((result) => (result ? resolve(result) : reject(new Error("Failed to capture video frame"))), "image/png"));
        return { blob, time: resultTime };
    } finally {
        video.removeAttribute("src");
        video.load();
    }
}

function buildCandidateTimes(position: VideoFramePosition, targetTime: number, endTime: number) {
    if (position === "current") {
        const times: number[] = [];
        const half = Math.floor(CLEAREST_WINDOW_SECONDS / 2 / CLEAREST_STEP_SECONDS);
        for (let i = -half; i <= half; i++) {
            const clamped = i === 0 ? targetTime : Math.max(0, Math.min(endTime, Math.round((targetTime + i * CLEAREST_STEP_SECONDS) * 1000) / 1000));
            if (times.every((time) => Math.abs(time - clamped) > 1e-6)) times.push(clamped);
        }
        return times;
    }
    const start = position === "first" ? 0 : Math.max(0, endTime - CLEAREST_WINDOW_SECONDS);
    const end = position === "first" ? Math.min(endTime, CLEAREST_WINDOW_SECONDS) : endTime;
    const times: number[] = [];
    for (let i = 0; i < CLEAREST_MAX_CANDIDATES; i++) {
        const next = Math.round((start + i * CLEAREST_STEP_SECONDS) * 1000) / 1000;
        if (i === CLEAREST_MAX_CANDIDATES - 1 || next >= end - 1e-6) {
            times.push(end);
            break;
        }
        times.push(next);
    }
    return times;
}

async function pickClearestTime(video: HTMLVideoElement, candidates: number[], targetTime: number, signal: AbortSignal) {
    const probe = document.createElement("canvas");
    let probeCtx: CanvasRenderingContext2D | null = null;
    let gray: Float32Array | null = null;
    let bestTime = candidates[0];
    let bestScore = -1;

    for (const time of candidates) {
        await seekVideo(video, time, signal);
        signal.throwIfAborted();
        if (!video.videoWidth || !video.videoHeight) throw new Error("视频画面解码失败");
        if (!probeCtx || !gray) {
            const scale = Math.min(1, CLEAREST_PROBE_MAX_WIDTH / video.videoWidth);
            probe.width = Math.max(1, Math.round(video.videoWidth * scale));
            probe.height = Math.max(1, Math.round(video.videoHeight * scale));
            probeCtx = probe.getContext("2d", { willReadFrequently: true });
            if (!probeCtx) throw new Error("视频画面解码失败");
            gray = new Float32Array(probe.width * probe.height);
        }
        probeCtx.drawImage(video, 0, 0, probe.width, probe.height);
        const score = laplacianVariance(probeCtx.getImageData(0, 0, probe.width, probe.height), gray);
        if (score > bestScore || (score === bestScore && Math.abs(time - targetTime) < Math.abs(bestTime - targetTime))) {
            bestScore = score;
            bestTime = time;
        }
    }

    if (bestTime !== candidates[candidates.length - 1]) {
        await seekVideo(video, bestTime, signal);
    }
    return bestTime;
}

function laplacianVariance(image: ImageData, gray: Float32Array) {
    const { data, width, height } = image;
    if (width < 3 || height < 3) return 0;
    for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
        gray[i] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
    }
    let sum = 0;
    let sumSq = 0;
    for (let y = 1; y < height - 1; y++) {
        const row = y * width;
        for (let x = 1; x < width - 1; x++) {
            const i = row + x;
            const lap = gray[i - width] + gray[i + width] + gray[i - 1] + gray[i + 1] - 4 * gray[i];
            sum += lap;
            sumSq += lap * lap;
        }
    }
    const count = (width - 2) * (height - 2);
    const mean = sum / count;
    return Math.max(0, sumSq / count - mean * mean);
}

async function seekVideo(video: HTMLVideoElement, time: number, signal: AbortSignal) {
    if (Math.abs(video.currentTime - time) > 1e-6) {
        const seeked = waitForVideo(video, "seeked", signal);
        video.currentTime = time;
        await seeked;
    } else if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
        await waitForVideo(video, "loadeddata", signal);
    }
}

function waitForVideo(video: HTMLVideoElement, eventName: "loadedmetadata" | "loadeddata" | "seeked", signal?: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
        const cleanup = () => {
            clearTimeout(timer);
            video.removeEventListener(eventName, finish);
            video.removeEventListener("error", fail);
            signal?.removeEventListener("abort", abort);
        };
        const finish = () => {
            cleanup();
            resolve();
        };
        const fail = () => {
            cleanup();
            reject(new Error("Failed to read video frame"));
        };
        const abort = () => {
            cleanup();
            reject(signal?.reason);
        };
        const timer = setTimeout(() => { cleanup(); reject(new Error("读取视频画面超时")); }, 10_000);
        video.addEventListener(eventName, finish);
        video.addEventListener("error", fail);
        signal?.addEventListener("abort", abort, { once: true });
        if (signal?.aborted) abort();
    });
}
