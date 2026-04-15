// ─── Configuration ──────────────────────────────────────────────
const MASTER_URL = 'http://localhost:8080';
const CHUNK_SIZE = 1024 * 1024; // 1MB per chunk

// ─── DOM References ─────────────────────────────────────────────
const workerList     = document.getElementById('worker-list');
const logs           = document.getElementById('logs');
const fileTable      = document.getElementById('fileList');
const fileInput      = document.getElementById('fileInput');
const uploadBtn      = document.getElementById('uploadBtn');
const browseBtn      = document.getElementById('browseBtn');
const uploadZone     = document.getElementById('uploadZone');
const selectedFile   = document.getElementById('selectedFile');
const progressContainer = document.getElementById('progressContainer');
const progressBar    = document.getElementById('progressBar');
const progressLabel  = document.getElementById('progressLabel');
const progressPercent = document.getElementById('progressPercent');
const emptyState     = document.getElementById('emptyState');
const fileCount      = document.getElementById('fileCount');

// ─── Utility Functions ──────────────────────────────────────────

function formatBytes(bytes) {
    if (!bytes || bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

function timeAgo(timestamp) {
    const seconds = Math.floor((Date.now() - timestamp) / 1000);
    if (seconds < 60) return `${seconds}s ago`;
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
    return `${Math.floor(seconds / 3600)}h ago`;
}

// ─── Toast Notifications ────────────────────────────────────────

function showToast(message, type = 'info') {
    const existing = document.querySelectorAll('.toast');
    existing.forEach(t => t.remove());

    const toast = document.createElement('div');
    toast.className = `toast ${type}`;
    toast.textContent = message;
    document.body.appendChild(toast);
    setTimeout(() => toast.remove(), 3500);
}

// ─── System Event Log ───────────────────────────────────────────

function logAction(msg, type = 'info') {
    const d = document.createElement('div');
    d.className = `log-entry log-${type}`;
    const now = new Date();
    const time = now.toLocaleTimeString();
    d.innerHTML = `<span class="log-time">[${time}]</span> ${msg}`;
    logs.prepend(d);

    // Keep log panel manageable
    while (logs.children.length > 100) {
        logs.removeChild(logs.lastChild);
    }
}

// ─── Drag & Drop Upload Zone ────────────────────────────────────

uploadZone.addEventListener('dragover', (e) => {
    e.preventDefault();
    uploadZone.classList.add('drag-over');
});

uploadZone.addEventListener('dragleave', () => {
    uploadZone.classList.remove('drag-over');
});

uploadZone.addEventListener('drop', (e) => {
    e.preventDefault();
    uploadZone.classList.remove('drag-over');
    if (e.dataTransfer.files.length > 0) {
        fileInput.files = e.dataTransfer.files;
        handleFileSelect();
    }
});

browseBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    fileInput.click();
});

fileInput.addEventListener('change', handleFileSelect);

function handleFileSelect() {
    const file = fileInput.files[0];
    if (!file) return;

    document.getElementById('selectedFilename').textContent = file.name;
    document.getElementById('selectedFilesize').textContent = formatBytes(file.size);
    selectedFile.style.display = 'flex';
}

// ─── Polling System Status ──────────────────────────────────────

let lastEventCount = 0;

async function updateStatus() {
    try {
        const res = await fetch(`${MASTER_URL}/system/status`);
        const data = await res.json();

        // ── Update Master Status ──
        const masterStatusEl = document.getElementById('master-status');
        masterStatusEl.className = 'node alive';
        masterStatusEl.innerHTML = `
            <div class="node-info">
                <span class="node-label">Master</span>
                <span class="node-port">:8080</span>
            </div>
            <div class="node-status-dot"></div>
        `;

        // ── Update Workers ──
        workerList.innerHTML = '';
        const workers = data.workers;
        for (const [url, info] of Object.entries(workers)) {
            const port = new URL(url).port;
            const el = document.createElement('div');
            el.className = `node ${info.isAlive ? 'alive' : 'dead'}`;
            el.innerHTML = `
                <div class="node-info">
                    <span class="node-label">Worker</span>
                    <span class="node-port">:${port}</span>
                </div>
                <div class="node-status-dot"></div>
            `;
            workerList.appendChild(el);
        }

        // ── Update Metrics ──
        const m = data.metrics;
        document.getElementById('metricWorkers').textContent = `${m.activeWorkers} / ${m.totalWorkers}`;
        document.getElementById('metricFiles').textContent = m.totalFiles;
        document.getElementById('metricChunks').textContent = m.totalChunks;
        document.getElementById('metricReplicas').textContent = m.totalReplicas;

        // Health status
        const healthCard = document.getElementById('healthCard');
        const healthValue = document.getElementById('metricHealth');
        healthCard.classList.remove('status-healthy', 'status-warning', 'status-danger');

        if (m.lostChunks > 0) {
            healthValue.textContent = 'CRITICAL';
            healthCard.classList.add('status-danger');
        } else if (m.underReplicated > 0) {
            healthValue.textContent = 'DEGRADED';
            healthCard.classList.add('status-warning');
        } else if (m.totalChunks > 0) {
            healthValue.textContent = 'HEALTHY';
            healthCard.classList.add('status-healthy');
        } else {
            healthValue.textContent = 'IDLE';
        }

        // ── Replication Health Bars ──
        const totalChunks = m.totalChunks || 1;
        document.getElementById('barHealthy').style.width = `${(m.healthyChunks / totalChunks) * 100}%`;
        document.getElementById('barUnder').style.width = `${(m.underReplicated / totalChunks) * 100}%`;
        document.getElementById('barLost').style.width = `${(m.lostChunks / totalChunks) * 100}%`;
        document.getElementById('countHealthy').textContent = m.healthyChunks;
        document.getElementById('countUnder').textContent = m.underReplicated;
        document.getElementById('countLost').textContent = m.lostChunks;

        // ── Update Files Table ──
        fileTable.innerHTML = '';
        const fileMap = data.fileMap;
        const fileNames = Object.keys(fileMap);
        fileCount.textContent = `${fileNames.length} file${fileNames.length !== 1 ? 's' : ''}`;

        if (fileNames.length === 0) {
            emptyState.style.display = 'block';
            document.getElementById('fileTable').style.display = 'none';
        } else {
            emptyState.style.display = 'none';
            document.getElementById('fileTable').style.display = 'table';

            for (const [filename, fileInfo] of Object.entries(fileMap)) {
                const tr = document.createElement('tr');

                // Filename
                const tdName = document.createElement('td');
                tdName.innerHTML = `<span class="file-name">${escapeHtml(filename)}</span>`;

                // Size
                const tdSize = document.createElement('td');
                tdSize.innerHTML = `<span class="file-size">${formatBytes(fileInfo.size)}</span>`;

                // Replicas
                const tdReplicas = document.createElement('td');
                const replicaBadges = fileInfo.chunks.map(c => {
                    return c.workers.map(w => {
                        const port = new URL(w).port;
                        const isAlive = workers[w] && workers[w].isAlive;
                        return `<span class="replica-badge ${isAlive ? 'alive' : 'dead'}">:${port}</span>`;
                    }).join('');
                }).join('');
                tdReplicas.innerHTML = replicaBadges || '<span class="file-size">—</span>';

                // Actions
                const tdAction = document.createElement('td');
                tdAction.className = 'actions-cell';

                const dlBtn = document.createElement('button');
                dlBtn.className = 'btn btn-success btn-sm';
                dlBtn.innerHTML = '⬇ Download';
                dlBtn.onclick = () => downloadFile(filename);

                const delBtn = document.createElement('button');
                delBtn.className = 'btn btn-danger btn-sm';
                delBtn.innerHTML = '✕ Delete';
                delBtn.onclick = () => deleteFile(filename);

                tdAction.appendChild(dlBtn);
                tdAction.appendChild(delBtn);

                tr.appendChild(tdName);
                tr.appendChild(tdSize);
                tr.appendChild(tdReplicas);
                tr.appendChild(tdAction);
                fileTable.appendChild(tr);
            }
        }

        // ── Sync Server Events to Log Panel ──
        if (data.recentEvents && data.recentEvents.length > lastEventCount) {
            const newEvents = data.recentEvents.slice(lastEventCount);
            for (const event of newEvents) {
                const time = new Date(event.timestamp).toLocaleTimeString();
                const d = document.createElement('div');
                d.className = `log-entry log-${event.type}`;
                d.innerHTML = `<span class="log-time">[${time}]</span> ${escapeHtml(event.message)}`;
                logs.prepend(d);
            }
            lastEventCount = data.recentEvents.length;
        }

    } catch (e) {
        // Master unreachable
        const masterStatusEl = document.getElementById('master-status');
        masterStatusEl.className = 'node dead';
        masterStatusEl.innerHTML = `
            <div class="node-info">
                <span class="node-label">Master</span>
                <span class="node-port">Disconnected</span>
            </div>
            <div class="node-status-dot"></div>
        `;

        document.getElementById('metricHealth').textContent = 'OFFLINE';
        document.getElementById('healthCard').className = 'metric-card health-card status-danger';
    }
}

// Poll every 2 seconds
setInterval(updateStatus, 2000);
updateStatus();

// ─── Upload Logic ───────────────────────────────────────────────

uploadBtn.addEventListener('click', async () => {
    const file = fileInput.files[0];
    if (!file) {
        showToast('Please select a file first', 'error');
        return;
    }

    const totalChunks = Math.ceil(file.size / CHUNK_SIZE);
    logAction(`Uploading "${file.name}" (${formatBytes(file.size)}) in ${totalChunks} chunk(s)...`, 'upload');

    progressContainer.style.display = 'block';
    progressBar.style.width = '0%';
    progressPercent.textContent = '0%';
    progressLabel.textContent = `Uploading ${file.name}...`;

    try {
        // Step 1: Request chunk allocation from Master
        const res = await fetch(`${MASTER_URL}/file/allocate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                filename: file.name,
                chunkCount: totalChunks,
                fileSize: file.size
            })
        });

        if (!res.ok) {
            const err = await res.json();
            throw new Error(err.error || 'Allocation failed');
        }

        const allocation = await res.json();
        let uploaded = 0;

        // Step 2: Upload each chunk directly to assigned workers
        for (let i = 0; i < totalChunks; i++) {
            const start = i * CHUNK_SIZE;
            const end = Math.min(file.size, start + CHUNK_SIZE);
            const chunkBlob = file.slice(start, end);
            const chunkBuffer = await chunkBlob.arrayBuffer();

            const targetWorkers = allocation.chunks[i].workers;
            const chunkId = allocation.chunks[i].chunkId;

            progressLabel.textContent = `Uploading chunk ${i + 1}/${totalChunks} to ${targetWorkers.length} worker(s)...`;

            let chunkSuccess = false;
            for (const workerUrl of targetWorkers) {
                try {
                    const uploadRes = await fetch(`${workerUrl}/file/chunk/${chunkId}`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/octet-stream' },
                        body: chunkBuffer
                    });

                    if (uploadRes.ok) {
                        const result = await uploadRes.json();
                        logAction(`Chunk ${i + 1} → ${new URL(workerUrl).port} ✓ (SHA: ${result.checksum?.substring(0, 12)}...)`, 'upload');
                        chunkSuccess = true;
                    } else {
                        logAction(`Chunk ${i + 1} → ${new URL(workerUrl).port} ✗ (${uploadRes.status})`, 'error');
                    }
                } catch (e) {
                    logAction(`Chunk ${i + 1} → ${new URL(workerUrl).port} ✗ (${e.message})`, 'error');
                }
            }

            if (!chunkSuccess) {
                throw new Error(`Failed to upload chunk ${i + 1} to any worker`);
            }

            uploaded++;
            const pct = Math.round((uploaded / totalChunks) * 100);
            progressBar.style.width = `${pct}%`;
            progressPercent.textContent = `${pct}%`;
        }

        progressLabel.textContent = 'Upload complete!';
        logAction(`✓ Upload complete: "${file.name}"`, 'upload');
        showToast(`"${file.name}" uploaded successfully!`, 'success');

        // Reset UI after delay
        setTimeout(() => {
            progressContainer.style.display = 'none';
            selectedFile.style.display = 'none';
            fileInput.value = '';
        }, 2500);

        updateStatus();

    } catch (e) {
        logAction(`✗ Upload failed: ${e.message}`, 'error');
        showToast(`Upload failed: ${e.message}`, 'error');
        progressLabel.textContent = 'Upload failed';
    }
});

// ─── Download Logic ─────────────────────────────────────────────

async function downloadFile(filename) {
    logAction(`Requesting download: "${filename}"...`, 'info');

    try {
        // Step 1: Get chunk locations from Master
        const res = await fetch(`${MASTER_URL}/file/location/${filename}`);
        if (!res.ok) throw new Error('File not found on any node');
        const data = await res.json();

        const chunks = [];

        // Step 2: Download each chunk (try replicas on failure)
        for (const chunk of data.chunks) {
            let success = false;

            for (const workerUrl of chunk.workers) {
                try {
                    logAction(`Fetching ${chunk.chunkId} from :${new URL(workerUrl).port}...`, 'info');
                    const chunkRes = await fetch(`${workerUrl}/file/chunk/${chunk.chunkId}`);

                    if (!chunkRes.ok) {
                        if (chunkRes.status === 500) {
                            logAction(`⚠ Corruption detected on :${new URL(workerUrl).port}! Trying next replica...`, 'critical');
                        }
                        continue;
                    }

                    const arrayBuffer = await chunkRes.arrayBuffer();
                    chunks.push(arrayBuffer);
                    success = true;
                    logAction(`✓ Got ${chunk.chunkId} from :${new URL(workerUrl).port}`, 'info');
                    break; // Got it from this worker, move to next chunk
                } catch (e) {
                    logAction(`✗ :${new URL(workerUrl).port} unreachable, trying next replica...`, 'warning');
                }
            }

            if (!success) {
                throw new Error(`Data loss! Could not retrieve chunk "${chunk.chunkId}" from any worker.`);
            }
        }

        // Step 3: Reassemble and trigger browser download
        const blob = new Blob(chunks);
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);

        logAction(`✓ Downloaded "${filename}" (${formatBytes(blob.size)})`, 'upload');
        showToast(`"${filename}" downloaded successfully!`, 'success');

    } catch (e) {
        logAction(`✗ Download error: ${e.message}`, 'error');
        showToast(`Download failed: ${e.message}`, 'error');
    }
}

// ─── Delete Logic ───────────────────────────────────────────────

async function deleteFile(filename) {
    if (!confirm(`Delete "${filename}" from all nodes? This cannot be undone.`)) return;

    logAction(`Deleting "${filename}"...`, 'delete');

    try {
        const res = await fetch(`${MASTER_URL}/file/${filename}`, {
            method: 'DELETE'
        });

        if (!res.ok) throw new Error('Delete failed');

        const result = await res.json();
        logAction(`✓ Deleted "${filename}" (${result.errors || 0} chunk errors)`, 'delete');
        showToast(`"${filename}" deleted from all nodes`, 'info');
        updateStatus();

    } catch (e) {
        logAction(`✗ Delete failed: ${e.message}`, 'error');
        showToast(`Delete failed: ${e.message}`, 'error');
    }
}

// ─── HTML Escaping (Security) ───────────────────────────────────

function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
}
