/**
 * Server phase 6, Task 8: the single-user core's first-run setup and updater shapes. The core and `@motion-studio/shared`
 * no longer have them (no server sends them: the routes answer 404); the screens that still read them (Welcome, the setup
 * buttons, Settings → Updates) go in Tasks 10–11, together with this file.
 */
import '@motion-studio/shared';

export type UpdatesState = 'active' | 'off' | 'unknown';

export interface SetupTaskState {
  state: 'idle' | 'running' | 'done' | 'failed' | 'cancelled';
  error?: 'timeout' | 'exit' | 'download' | 'start';
  bytes?: number;
  total?: number | null;
  loginUrl?: string;
}

export interface SetupStatus {
  platform: 'windows' | 'mac' | 'linux' | 'other';
  allowed: boolean;
  claudeManual: string;
  ffmpeg: { version: string; source: string; sizeBytes: number; license: string } | null;
  tasks: { claudeInstall: SetupTaskState; claudeLogin: SetupTaskState; ffmpegInstall: SetupTaskState };
}

declare module '@motion-studio/shared' {
  interface DoctorCheck {
    action?: 'install-claude' | 'sign-in' | 'install-ffmpeg';
  }
  interface WorkspaceInfo {
    suggestedPath?: string;
  }
}
