export type VideoModel = 'kling-4.5' | 'seedance-2.5' | 'minimax-h3';

export interface VideoModelSpec {
  label: string; text: string; image: string; minSec: number; maxSec: number;
  resolutions: readonly string[]; defaultResolution: string; audio: boolean; promptRequiredForImage: boolean;
}

export const VIDEO_MODELS: Record<VideoModel, VideoModelSpec> = {
  'kling-4.5': { label: 'Kling 4.5', text: 'kling-video/v4.5-preview/text-to-video', image: 'kling-video/v4.5-preview/image-to-video', minSec: 3, maxSec: 45, resolutions: ['1080p', '480p-draft'], defaultResolution: '1080p', audio: false, promptRequiredForImage: false },
  'seedance-2.5': { label: 'Seedance 2.5', text: 'bytedance/seedance-2.5/text-to-video', image: 'bytedance/seedance-2.5/image-to-video', minSec: 4, maxSec: 30, resolutions: ['480p', '720p', '1080p'], defaultResolution: '720p', audio: true, promptRequiredForImage: false },
  'minimax-h3': { label: 'MiniMax H3', text: 'minimax/h3/text-to-video', image: 'minimax/h3/image-to-video', minSec: 5, maxSec: 15, resolutions: ['2K'], defaultResolution: '2K', audio: false, promptRequiredForImage: true },
};

export const VIDEO_ASPECTS = ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16'] as const;
export const VIDEO_DEFAULT_DURATION_SEC = 5;
