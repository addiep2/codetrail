export interface TrailEvent {
    time: number;
    timeIso: string;
    type: string;
    size: number;
    duration?: number;      // ms, for typing bursts
    deleted?: number;       // chars removed, for typing bursts
    lines?: number;         // line count, for bulk inserts
    linesAdded?: number;    // for untracked-change diffs
    linesRemoved?: number;
    preview?: string[];     // first line(s) of added content
}

export interface FileStats {
    edits: number;
    pastes: number;
    pauses: number;
    lastEditTime: number | null;
    lastEditLine: number | null;
    lastKnownHash: string | null;
    lastKnownLength: number;
    burstStart: number | null;
    burstAdded: number;
    burstDeleted: number;
    recordingDelta: number;
    snapshotHistory: Array<{ time: number; hash: string }>;
    events: TrailEvent[];
}