/**
 * Latest-frame store for live browser views.
 *
 * Frames arrive at ~1 fps from a worker; keeping only the newest one per machine
 * bounds memory and makes the UI a simple image poll instead of a video pipeline.
 */
export interface LiveFrame {
  streamId: string;
  ts: number;
  mime: string;
  data: string;
  url?: string;
}

export interface LiveStatus {
  streamId: string;
  running: boolean;
  url?: string;
  error?: string;
}

export class LiveBrowserView {
  private frames = new Map<string, LiveFrame>();
  private statuses = new Map<string, LiveStatus>();

  setFrame(machineId: string, frame: LiveFrame): void {
    this.frames.set(machineId, frame);
  }

  getFrame(machineId: string): LiveFrame | undefined {
    return this.frames.get(machineId);
  }

  setStatus(machineId: string, status: LiveStatus): void {
    this.statuses.set(machineId, status);
    if (!status.running) this.frames.delete(machineId);
  }

  getStatus(machineId: string): LiveStatus | undefined {
    return this.statuses.get(machineId);
  }

  listStatuses(): Array<{ machineId: string } & LiveStatus> {
    return [...this.statuses.entries()].map(([machineId, status]) => ({ machineId, ...status }));
  }
}
