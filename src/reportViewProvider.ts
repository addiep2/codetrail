import * as vscode from 'vscode';
import { FileStats } from './types';
import { AiScoreResult } from './analysis';

export class ReportViewProvider implements vscode.WebviewViewProvider {
    public static readonly viewType = 'codetrail.reportView';
    private _view?: vscode.WebviewView;
    private _lastStats?: FileStats;
    private _lastAi?: AiScoreResult;

    resolveWebviewView(webviewView: vscode.WebviewView) {
        this._view = webviewView;
        webviewView.webview.options = { enableScripts: true };
        webviewView.webview.html = this._getHtml();

        webviewView.webview.onDidReceiveMessage((msg) => {
            if (msg.command === 'generateReport') {
                vscode.commands.executeCommand('codetrail.generateReport');
            }
            if (msg.command === 'showTimelapse') {
                vscode.commands.executeCommand('codetrail.showTimelapse');
            }
        });

        if (this._lastStats) {
            this.updateStats(this._lastStats, this._lastAi);
        }
    }

    public updateStats(stats: FileStats, ai?: AiScoreResult) {
        this._lastStats = stats;
        this._lastAi = ai;
        this._view?.webview.postMessage({
            type: 'stats',
            edits: stats.edits,
            pastes: stats.pastes,
            pauses: stats.pauses,
            events: stats.events.slice(-200),
            ai,
        });
    }

    private _getHtml(): string {
        return /* html */ `<!DOCTYPE html>
<html>
<body style="font-family: var(--vscode-font-family); padding: 8px; color: var(--vscode-foreground);">
    <div>Edits: <b id="edits">0</b></div>
    <div>Bulk inserts: <b id="pastes">0</b></div>
    <div>Pauses: <b id="pauses">0</b></div>

    <div style="margin-top:10px;">
        <div style="display:flex; justify-content:space-between; font-size:12px;">
            <span>Process AI-likeness</span><span id="ai-pct">\u2013</span>
        </div>
        <div style="height:8px; background:var(--vscode-input-background); border-radius:4px; overflow:hidden;">
            <div id="ai-bar" style="height:100%; width:0%; background:var(--vscode-charts-green); transition:width 0.4s;"></div>
        </div>
        <div id="ai-factors" style="font-size:11px; opacity:0.75; margin-top:4px;"></div>
    </div>

    <div style="margin-top:10px; display:flex; gap:6px;">
        <button id="btn-report">Writing Report</button>
        <button id="btn-timelapse">Timelapse</button>
    </div>

    <h4 style="margin: 12px 0 4px;">Pastes</h4>
    <div id="pastes-list"></div>

    <h4 style="margin: 12px 0 4px;">Timeline</h4>
    <div id="timeline"></div>

    <script>
        const vscodeApi = acquireVsCodeApi();
        document.getElementById('btn-report').onclick = () => vscodeApi.postMessage({ command: 'generateReport' });
        document.getElementById('btn-timelapse').onclick = () => vscodeApi.postMessage({ command: 'showTimelapse' });

        const COLORS = {
            'bulk-insert': 'var(--vscode-charts-orange)',
            'pause': 'var(--vscode-charts-blue)',
            'untracked-change': 'var(--vscode-charts-red)',
            'typing-burst': 'var(--vscode-charts-green)',
            'recording-started': 'var(--vscode-charts-purple)',
            'recording-resumed': 'var(--vscode-charts-purple)',
            'recording-stopped': 'var(--vscode-charts-purple)',
            'recording-summary': 'var(--vscode-charts-purple)',
            'snapshot': 'var(--vscode-descriptionForeground)',
        };
        const LABELS = {
            'bulk-insert': (e) => 'Pasted/inserted ' + e.size + ' chars',
            'pause': (e) => 'Paused ' + Math.round(e.size / 1000) + 's',
            'untracked-change': (e) => e.linesAdded !== undefined
                ? 'Untracked: +' + e.linesAdded + ' / \u2212' + e.linesRemoved + ' lines'
                : 'Changed ' + (e.size >= 0 ? '+' : '') + e.size + ' chars while untracked',
            'typing-burst': (e) => 'Typed +' + e.size +
                (e.deleted ? ' / \u2212' + e.deleted : '') +
                ' chars over ' + Math.max(1, Math.round((e.duration ?? 0) / 1000)) + 's',
            'recording-started': () => 'Recording started',
            'recording-resumed': () => 'Recording resumed',
            'recording-stopped': () => 'Recording stopped',
            'recording-summary': (e) => 'Net change this recording: ' + (e.size >= 0 ? '+' : '') + e.size + ' chars',
            'snapshot': (e) => 'Saved (' + e.size + ' chars)',
        };

        function fmtTime(epoch) {
            return new Date(epoch).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        }

        window.addEventListener('message', (event) => {
            const msg = event.data;
            if (msg.type !== 'stats') return;

            document.getElementById('edits').textContent = msg.edits;
            document.getElementById('pastes').textContent = msg.pastes;
            document.getElementById('pauses').textContent = msg.pauses;

            if (msg.ai) {
                document.getElementById('ai-pct').textContent = msg.ai.score + '%';
                const bar = document.getElementById('ai-bar');
                bar.style.width = msg.ai.score + '%';
                bar.style.background = msg.ai.score > 60 ? 'var(--vscode-charts-red)'
                    : msg.ai.score > 30 ? 'var(--vscode-charts-orange)' : 'var(--vscode-charts-green)';
                document.getElementById('ai-factors').textContent = msg.ai.factors.join(' \u00B7 ');
            }

            // ---- Pastes summary ----
            const pastesList = document.getElementById('pastes-list');
            pastesList.innerHTML = '';
            const pasteEvents = (msg.events || []).filter(e => e.type === 'bulk-insert');
            if (pasteEvents.length === 0) {
                pastesList.innerHTML = '<i style="opacity:0.7">No pastes recorded</i>';
            } else {
                const totalChars = pasteEvents.reduce((sum, e) => sum + e.size, 0);
                const header = document.createElement('div');
                header.style.cssText = 'font-size:12px; opacity:0.8; padding-bottom:4px;';
                header.textContent = pasteEvents.length + ' paste(s), ' + totalChars + ' chars total';
                pastesList.appendChild(header);

                for (const e of pasteEvents.slice().reverse()) {
                    const row = document.createElement('div');
                    row.style.cssText = 'padding:3px 0; font-size:12px; border-top:1px solid var(--vscode-panel-border);';
                    const meta = document.createElement('div');
                    meta.style.opacity = '0.7';
                    meta.textContent = fmtTime(e.time) + ' \u2022 ' + e.size + ' chars' +
                        (e.lines ? ' \u2022 ' + e.lines + ' lines' : '');
                    row.appendChild(meta);
                    if (e.preview && e.preview[0]) {
                        const code = document.createElement('code');
                        code.style.cssText = 'font-family:var(--vscode-editor-font-family); font-size:11px; opacity:0.9; display:block; white-space:pre; overflow:hidden; text-overflow:ellipsis;';
                        code.textContent = e.preview[0];
                        row.appendChild(code);
                    }
                    pastesList.appendChild(row);
                }
            }

            // ---- Timeline ----
            const timeline = document.getElementById('timeline');
            timeline.innerHTML = '';
            if (!msg.events || msg.events.length === 0) {
                timeline.innerHTML = '<i style="opacity:0.7">No notable events yet</i>';
                return;
            }
            for (const e of msg.events.slice().reverse()) {
                const row = document.createElement('div');
                row.style.cssText =
                    'display:flex; gap:6px; align-items:baseline; padding:2px 0; font-size:12px;';
                const dot = document.createElement('span');
                dot.style.cssText =
                    'width:8px; height:8px; border-radius:50%; flex-shrink:0; background:' +
                    (COLORS[e.type] || 'var(--vscode-foreground)');
                const time = document.createElement('span');
                time.style.opacity = '0.7';
                time.textContent = fmtTime(e.time);
                const label = document.createElement('span');
                label.textContent = LABELS[e.type] ? LABELS[e.type](e) : e.type;
                row.append(dot, time, label);
                timeline.appendChild(row);
            }
        });
    </script>
</body>
</html>`;
    }
}