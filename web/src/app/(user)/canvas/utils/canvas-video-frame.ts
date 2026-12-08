"use client";

import { downloadRemoteMedia } from "@/services/file-storage";
import { getProxyUrl } from "@/services/image-storage";

export type VideoFramePosition = "first" | "last" | "current";

export async function captureVideoFrame(source: string, position: VideoFramePosition, currentTime: number, signal?: AbortSignal) {
    if (!source) throw new Error("视频没有可读取的媒体来源");
    const lifetime = AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]);
    lifetime.throwIfAborted();
    try {
        return await captureFrameDirect(source, position, currentTime, lifetime);
    } catch (error) {
        lifetime.throwIfAborted();
        if (error instanceof RangeError || getProxyUrl(source) === source) throw error;

        const localUrl = URL.createObjectURL(await downloadRemoteMedia(source, { signal: lifetime }));
        try {
            return await captureFrameDirect(localUrl, position, currentTime, lifetime);
        } finally {
            URL.revokeObjectURL(localUrl);
        }
    }
}

async function captureFrameDirect(source: string, position: VideoFramePosition, currentTime: number, signal: AbortSignal) {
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
        const time = position === "first" ? 0 : position === "last" ? endTime : Math.min(currentTime, endTime);
        if (time) {
            const seeked = waitForVideo(video, "seeked", signal);
            video.currentTime = time;
            await seeked;
        } else if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
            await waitForVideo(video, "loadeddata", signal);
        }

        signal.throwIfAborted();
        if (!video.videoWidth || !video.videoHeight) throw new Error("视频画面解码失败");
        const canvas = document.createElement("canvas");
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        canvas.getContext("2d")!.drawImage(video, 0, 0);
        return await new Promise<Blob>((resolve, reject) => canvas.toBlob((result) => (result ? resolve(result) : reject(new Error("Failed to capture video frame"))), "image/png"));
    } finally {
        video.removeAttribute("src");
        video.load();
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
