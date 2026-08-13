import { FileStats } from './types';

export interface AiScoreResult {
    score: number; // 0-100
    factors: string[];
}

export function computeAiScore(stats: FileStats): AiScoreResult {
    const factors: string[] = [];
    let score = 0;

    const pastedChars = stats.events
        .filter(e => e.type === 'bulk-insert')
        .reduce((s, e) => s + e.size, 0);
    const untrackedChars = stats.events
        .filter(e => e.type === 'untracked-change' && e.size > 0)
        .reduce((s, e) => s + e.size, 0);
    const typedChars = stats.events
        .filter(e => e.type === 'typing-burst')
        .reduce((s, e) => s + e.size, 0);

    const totalObserved = pastedChars + untrackedChars + typedChars;
    if (totalObserved < 50) {
        return { score: 0, factors: ['Not enough activity to analyze'] };
    }

    // Factor 1: fraction of content that arrived in bulk (up to 50 pts)
    const bulkRatio = (pastedChars + untrackedChars) / totalObserved;
    score += Math.round(bulkRatio * 50);
    if (bulkRatio > 0.5) {
        factors.push(`${Math.round(bulkRatio * 100)}% of content arrived via paste or untracked changes`);
    }

    // Factor 2: large individual pastes (up to 20 pts)
    const bigPastes = stats.events.filter(e => e.type === 'bulk-insert' && e.size > 200).length;
    score += Math.min(20, bigPastes * 7);
    if (bigPastes > 0) {
        factors.push(`${bigPastes} paste(s) over 200 chars`);
    }

    // Factor 3: pause-then-paste pattern (up to 20 pts)
    let pausePasteCombos = 0;
    for (let i = 1; i < stats.events.length; i++) {
        if (stats.events[i].type === 'bulk-insert' && stats.events[i - 1].type === 'pause') {
            pausePasteCombos++;
        }
    }
    score += Math.min(20, pausePasteCombos * 10);
    if (pausePasteCombos > 0) {
        factors.push(`${pausePasteCombos} pause\u2192paste pattern(s)`);
    }

    // Factor 4: low revision behavior — polished code with few deletions (up to 10 pts)
    const deletedChars = stats.events
        .filter(e => e.type === 'typing-burst')
        .reduce((s, e) => s + (e.deleted ?? 0), 0);
    if (typedChars > 200 && deletedChars / typedChars < 0.05) {
        score += 10;
        factors.push('Very few corrections while typing');
    }

    score = Math.max(0, Math.min(100, score));
    if (factors.length === 0) {
        factors.push('Writing pattern consistent with incremental authorship');
    }
    return { score, factors };
}

export function generateMarkdownReport(
    fileName: string,
    stats: FileStats,
    ai: AiScoreResult
): string {
    const lines: string[] = [];
    lines.push(`# CodeTrail Writing Report: ${fileName}`);
    lines.push('');
    lines.push(`Generated: ${new Date().toLocaleString()}`);
    lines.push('');
    lines.push('## Summary');
    lines.push('');
    lines.push(`- Edit locations: ${stats.edits}`);
    lines.push(`- Pastes / bulk inserts: ${stats.pastes}`);
    lines.push(`- Pauses: ${stats.pauses}`);
    lines.push(`- Snapshots recorded: ${stats.snapshotHistory.length}`);
    lines.push(`- Process-based AI-likeness estimate: **${ai.score}%**`);
    lines.push('');
    lines.push('## Signals');
    lines.push('');
    for (const f of ai.factors) {
        lines.push(`- ${f}`);
    }
    lines.push('');
    lines.push('> Note: this estimate reflects *how* the file was written (paste ratios, timing');
    lines.push('> patterns, untracked changes) \u2014 not a content-based AI detection verdict.');
    lines.push('');
    lines.push('## Timeline');
    lines.push('');
    for (const e of stats.events) {
        const t = new Date(e.time).toLocaleTimeString();
        switch (e.type) {
            case 'typing-burst':
                lines.push(`- ${t} \u2014 typed +${e.size}${e.deleted ? ` / \u2212${e.deleted}` : ''} chars over ${Math.round((e.duration ?? 0) / 1000)}s`);
                break;
            case 'bulk-insert':
                lines.push(`- ${t} \u2014 **pasted ${e.size} chars**${e.preview?.[0] ? ` \u2014 \`${e.preview[0]}\`` : ''}`);
                break;
            case 'pause':
                lines.push(`- ${t} \u2014 paused ${Math.round(e.size / 1000)}s`);
                break;
            case 'untracked-change':
                lines.push(`- ${t} \u2014 **untracked change** ${e.linesAdded !== undefined ? `+${e.linesAdded}/\u2212${e.linesRemoved} lines` : `${e.size} chars`}`);
                break;
            case 'snapshot':
                lines.push(`- ${t} \u2014 snapshot saved (${e.size} chars)`);
                break;
            case 'recording-started':
            case 'recording-resumed':
            case 'recording-stopped':
                lines.push(`- ${t} \u2014 *${e.type.split('-').join(' ')}*`);
                break;
            case 'recording-summary':
                lines.push(`- ${t} \u2014 net change this recording: ${e.size >= 0 ? '+' : ''}${e.size} chars`);
                break;
        }
    }
    lines.push('');
    return lines.join('\n');
}