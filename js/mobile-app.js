// ============================================================
// DDC CẤP THÉP MOBILE PWA (DỰ ÁN ĐỘC LẬP)
// - Quét kết hợp: Tesseract.js OCR miễn phí trên máy + Gemini AI Vision (tùy chọn)
// - Tự đối chiếu Số phiếu (Cột L) / Số tham chiếu (Cột M) với Google Sheet Tiến Độ Cấp
// - Chọn loại thép xuất, số lượng, vị trí xuất từ tồn bãi 3D & lưu thẳng lên Google Sheet
// ============================================================

let rawProgressData = [];
let rawActualInvData = [];

const MobileApp = (function () {
    const GEMINI_KEY_STORAGE = 'DDC_MOBILE_GEMINI_KEY';

    let activeTab = 'scan';
    let previousTab = 'scan';
    let ticketFilterMode = 'UNFINISHED';
    let activeGroupKey = null;
    let detailDrafts = new Map();
    let isPinAuthenticated = false;
    let deferredInstallPrompt = null;

    let currentScanData = null;
    let currentAllocKey = null;
    let currentAllocMaxQty = 0;

    // Live QR-Style Camera Scanner State
    let liveStream = null;
    let liveActive = false;
    let liveFacingMode = 'environment';
    let liveTorchOn = false;
    let liveQrTimer = null;
    let liveOcrBusy = false;
    let liveOcrWorker = null;
    let liveOcrWorkerPromise = null;
    let liveBarcodeDetector = null;
    let liveHitLocked = false;
    let cachedSheetTokens = new Map();

    function stripAccents(str) {
        return String(str || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D');
    }

    function isHeaderLeakRow(r) {
        const code = String(r && r.code ? r.code : '').trim().toLowerCase();
        const name = String(r && r.name ? r.name : '').trim().toLowerCase();
        return code === 'material' || code === 'mã vật tư' || code === 'mã vt' || name === 'material description';
    }

    function toast(msg, type = 'info') {
        const wrap = document.getElementById('mToastWrap');
        if (!wrap) return;
        const el = document.createElement('div');
        el.className = `m-toast ${type}`;
        const ico = type === 'success' ? 'fa-circle-check' : (type === 'danger' ? 'fa-circle-exclamation' : (type === 'warning' ? 'fa-triangle-exclamation' : 'fa-circle-info'));
        el.innerHTML = `<i class="fa-solid ${ico}"></i><span>${escapeHtml(msg)}</span>`;
        wrap.appendChild(el);
        setTimeout(() => { el.style.opacity = '0'; setTimeout(() => el.remove(), 220); }, 3200);
    }

    function setConnUI(state, text) {
        const dot = document.getElementById('mConnDot');
        const txt = document.getElementById('mConnText');
        if (dot) dot.className = `m-dot ${state}`;
        if (txt) txt.textContent = text;
    }

    function updateEngineBadge() {
        const key = (localStorage.getItem(GEMINI_KEY_STORAGE) || '').trim();
        const badge = document.getElementById('mEngineBadge');
        if (badge) {
            badge.textContent = key
                ? 'Quét trực tiếp như QR · Live OCR + Gemini AI'
                : 'Quét trực tiếp như QR · Tự bắt Số Phiếu & QR';
        }
    }

    // ==================== BOOTSTRAP & SYNC GOOGLE SHEET ====================
    function applyDataset(data) {
        if (!data) return;
        rawProgressData = (data.progress || []).filter(r => !isHeaderLeakRow(r));
        rawActualInvData = (data.actualInv || []).filter(r => !isHeaderLeakRow(r));

        if (typeof normalizeAllProjects === 'function') normalizeAllProjects();
        cachedSheetTokens = buildKnownSheetTokens();
        updateOpenTicketsBadge();
        renderTicketList();
        if (activeGroupKey) renderTicketDetail(activeGroupKey, true);
        if (currentScanData) renderScanMatches();
    }

    async function persistCache() {
        await SteelCache.set({ progress: rawProgressData, actualInv: rawActualInvData });
    }

    async function bootstrap() {
        updateEngineBadge();
        const apiInp = document.getElementById('mApiUrlInput');
        if (apiInp) apiInp.value = getApiUrl() || '';
        const gemInp = document.getElementById('mGeminiKeyInput');
        if (gemInp) gemInp.value = localStorage.getItem(GEMINI_KEY_STORAGE) || '';

        const apiUrl = getApiUrl();
        const cached = await SteelCache.get();
        if (cached && cached.data) {
            applyDataset(cached.data);
            setConnUI(apiUrl ? 'syncing' : 'live', apiUrl ? 'Đang đồng bộ Sheet...' : 'Dữ liệu cục bộ');
        }

        if (apiUrl) await refreshData(false);
    }

    async function refreshData(forceRefresh = false) {
        const apiUrl = getApiUrl();
        const btn = document.getElementById('btnMobileSync');
        if (btn) btn.querySelector('i').classList.add('fa-spin');
        try {
            if (!apiUrl) {
                setConnUI('error', 'Chưa cấu hình URL Sheet');
                return;
            }
            setConnUI('syncing', 'Đang tải Google Sheet...');
            const live = await SteelAPI.fetchLive(forceRefresh);
            if (live) {
                applyDataset(live);
                await persistCache();
                const nowStr = new Date().toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });
                setConnUI('live', `Sheet Live · ${nowStr}`);
                if (forceRefresh) toast('Đã đồng bộ dữ liệu mới nhất từ Google Sheet!', 'success');
            }
        } catch (err) {
            setConnUI('error', 'Lỗi đồng bộ Sheet');
            if (forceRefresh) toast('Không thể đồng bộ: ' + err.message, 'danger');
        } finally {
            if (btn) btn.querySelector('i').classList.remove('fa-spin');
        }
    }

    // ==================== NAVIGATION ====================
    function switchTab(tab) {
        if (liveActive) stopLiveScanner();
        if (tab !== 'detail') {
            previousTab = tab;
            activeGroupKey = null;
            detailDrafts.clear();
            updateStickySaveBar();
        }
        activeTab = tab;

        document.querySelectorAll('.m-view').forEach(v => v.classList.remove('is-active'));
        const viewId = tab === 'scan' ? 'viewScan' : (tab === 'tickets' ? 'viewTickets' : (tab === 'settings' ? 'viewSettings' : 'viewDetail'));
        const viewEl = document.getElementById(viewId);
        if (viewEl) viewEl.classList.add('is-active');

        document.querySelectorAll('#mBottomNav .m-nav-item').forEach(btn => {
            btn.classList.toggle('is-active', btn.getAttribute('data-tab') === (tab === 'detail' ? previousTab : tab));
        });

        if (tab === 'tickets') renderTicketList();
        window.scrollTo({ top: 0, behavior: 'instant' });
    }

    // ==================== TICKET GROUPING (100% LOGIC TIẾN ĐỘ CẤP THÉP) ====================
    function buildProgressGroups() {
        const groups = {};
        (rawProgressData || []).forEach(r => {
            const docKey = (r.colL || '') + '|' + (r.colM || '');
            if (docKey === '|') return;
            if (!groups[docKey]) {
                groups[docKey] = {
                    key: docKey,
                    date: r.date || '-',
                    colL: r.colL || '(Trống)',
                    colM: r.colM || '(Trống)',
                    project: r.project || '',
                    count: 0,
                    totalQty: 0,
                    totalProgQty: 0,
                    lastUpdated: r.lastUpdated || '',
                    hasOver: false,
                    hasMissing: false,
                    items: []
                };
            }
            const g = groups[docKey];
            g.count++;
            g.totalQty += (parseFloat(r.qty) || 0);
            g.totalProgQty += (parseFloat(r.progQty) || 0);
            g.items.push(r);

            const m = getProgressItemMetrics(r);
            if (m.isOver) g.hasOver = true;
            if (m.isMissing) g.hasMissing = true;
            if (r.lastUpdated) g.lastUpdated = r.lastUpdated;
        });
        return groups;
    }

    function updateOpenTicketsBadge() {
        const groups = buildProgressGroups();
        let unfinished = 0;
        Object.values(groups).forEach(g => { if (g.hasMissing) unfinished++; });
        const badge = document.getElementById('mOpenTicketsBadge');
        if (badge) {
            badge.textContent = unfinished;
            badge.style.display = unfinished > 0 ? 'inline-flex' : 'none';
        }
    }

    function setTicketFilter(mode, btnEl) {
        ticketFilterMode = mode;
        document.querySelectorAll('#mTicketFilterPills .m-pill').forEach(b => b.classList.remove('is-active'));
        if (btnEl) btnEl.classList.add('is-active');
        renderTicketList();
    }

    function renderTicketCardHtml(g) {
        const safeKey = escapeJsStr(g.key);
        const isCompleted = !g.hasMissing;
        const pct = g.totalQty > 0 ? Math.min(100, Math.round((g.totalProgQty / g.totalQty) * 100)) : (isCompleted ? 100 : 0);
        let cardCls = '';
        let badgeHtml = `<span class="m-status-badge pending">Đang cấp · ${pct}%</span>`;
        if (g.hasOver) {
            cardCls = 'is-over';
            badgeHtml = `<span class="m-status-badge over"><i class="fa-solid fa-triangle-exclamation"></i> Cấp Dư</span>`;
        } else if (isCompleted) {
            cardCls = 'is-done';
            badgeHtml = `<span class="m-status-badge done"><i class="fa-solid fa-check-double"></i> Hoàn thành</span>`;
        }
        return `<div class="m-ticket-card ${cardCls}" onclick="MobileApp.openTicketDetail('${safeKey}')">
            <div class="m-tc-top">
                <div>
                    <div class="m-tc-phieu m-mono"><i class="fa-solid fa-file-lines text-brand"></i> P: ${escapeHtml(g.colL)}</div>
                    <div class="m-tc-sub">Lệnh: <strong>${escapeHtml(g.colM)}</strong> · ${escapeHtml(g.date)}</div>
                </div>
                ${badgeHtml}
            </div>
            <div class="m-tc-proj"><i class="fa-regular fa-building"></i> ${escapeHtml(g.project || 'Chưa rõ dự án')}</div>
            <div class="m-bar"><div class="m-bar-fill" style="width:${pct}%;"></div></div>
            <div class="m-tc-foot">
                <span>${g.count} Mã VT · Đã cấp ${fmt(g.totalProgQty)} / ${fmt(g.totalQty)}</span>
                <span class="text-brand">Chọn xuất <i class="fa-solid fa-chevron-right"></i></span>
            </div>
        </div>`;
    }

    function renderTicketList() {
        const listEl = document.getElementById('mTicketList');
        const countEl = document.getElementById('mTicketCountLbl');
        if (!listEl) return;

        const q = stripAccents((document.getElementById('mTicketSearch')?.value || '').trim()).toLowerCase();
        const groups = Object.values(buildProgressGroups()).filter(g => {
            const isMovedToOver = g.hasOver && !g.hasMissing;
            if (ticketFilterMode === 'OVER') {
                if (!g.hasOver) return false;
            } else if (ticketFilterMode === 'UNFINISHED') {
                if (!g.hasMissing) return false;
            } else if (ticketFilterMode === 'COMPLETED') {
                if (g.hasMissing || isMovedToOver) return false;
            }
            if (!q) return true;
            const hay = stripAccents(`${g.colL} ${g.colM} ${g.project} ${g.date} ${g.items.map(i => `${i.code} ${i.name}`).join(' ')}`).toLowerCase();
            return hay.includes(q);
        });

        if (countEl) countEl.textContent = `Hiển thị ${groups.length} phiếu xuất kho`;
        if (groups.length === 0) {
            listEl.innerHTML = `<div class="m-card text-center m-help-text" style="padding:28px 14px;">Không có phiếu xuất nào khớp điều kiện lọc.</div>`;
            return;
        }
        listEl.innerHTML = groups.slice(0, 120).map(renderTicketCardHtml).join('');
    }

    // ==================== LIVE QR-STYLE CAMERA SCANNER ====================
    function playScanBeep() {
        try {
            if (navigator.vibrate) navigator.vibrate([70, 30, 70]);
            const AudioCtx = window.AudioContext || window.webkitAudioContext;
            if (!AudioCtx) return;
            const ctx = new AudioCtx();
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            osc.type = 'sine';
            osc.frequency.setValueAtTime(1480, ctx.currentTime);
            osc.frequency.setValueAtTime(1960, ctx.currentTime + 0.07);
            gain.gain.setValueAtTime(0.16, ctx.currentTime);
            gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.18);
            osc.connect(gain);
            gain.connect(ctx.destination);
            osc.start();
            osc.stop(ctx.currentTime + 0.19);
            setTimeout(() => ctx.close().catch(() => {}), 300);
        } catch (e) {}
    }

    function setLiveStatus(text) {
        const el = document.getElementById('mLiveStatusText');
        if (el) el.textContent = text;
    }

    function buildKnownSheetTokens() {
        const map = new Map();
        (rawProgressData || []).forEach(r => {
            const cL = String(r.colL || '').trim();
            const cM = String(r.colM || '').trim();
            if (cL.length >= 5) map.set(cL.toUpperCase(), { field: 'soPhieu', val: cL });
            if (cM.length >= 5) map.set(cM.toUpperCase(), { field: 'soThamChieu', val: cM });
        });
        return map;
    }

    function getKnownSheetTokens() {
        if (cachedSheetTokens.size === 0 && rawProgressData && rawProgressData.length > 0) {
            cachedSheetTokens = buildKnownSheetTokens();
        }
        return cachedSheetTokens;
    }

    function parseQrOrBarcodePayload(rawVal) {
        const raw = String(rawVal || '').trim();
        if (!raw) return null;
        try {
            const obj = JSON.parse(raw);
            if (obj && typeof obj === 'object') {
                return {
                    soPhieu: String(obj.soPhieu || obj.phieu || obj.docNo || obj.no || '').trim(),
                    soThamChieu: String(obj.soThamChieu || obj.ref || obj.reference || obj.lenh || '').trim(),
                    ngay: String(obj.ngay || obj.date || '').trim(),
                    donViNhan: String(obj.donViNhan || obj.receiver || '').trim(),
                    duAn: String(obj.duAn || obj.project || '').trim(),
                    noiDung: String(obj.noiDung || '').trim(),
                    items: Array.isArray(obj.items) ? obj.items : [],
                    method: 'Quét Mã QR Trực Tiếp'
                };
            }
        } catch (e) {}

        const parsed = parseDdcGoodsIssueText(raw);
        if (!parsed.soPhieu && !parsed.soThamChieu) {
            const clean = raw.replace(/\s+/g, '');
            if (/^\d{8,12}$/.test(clean)) parsed.soPhieu = clean;
            else if (/^[A-Z0-9\-\/]{4,20}$/i.test(clean)) parsed.soThamChieu = clean;
            else parsed.soPhieu = raw.slice(0, 32);
        }
        parsed.method = 'Quét Mã QR / Barcode Trực Tiếp';
        return parsed;
    }

    function grabLiveFrameCanvas(cropReticle = true, contrastBoost = false, maxW = 640) {
        const video = document.getElementById('mLiveVideo');
        if (!video || !video.videoWidth || !video.videoHeight) return null;
        const vw = video.videoWidth;
        const vh = video.videoHeight;

        let sx = 0, sy = 0, sw = vw, sh = vh;
        if (cropReticle) {
            sw = Math.round(vw * 0.84);
            sh = Math.round(vh * 0.42);
            sx = Math.round((vw - sw) / 2);
            sy = Math.round((vh - sh) / 2);
        }

        const c = document.getElementById('mLiveWorkCanvas') || document.createElement('canvas');
        const targetW = Math.min(maxW, sw);
        const scale = targetW / sw;
        c.width = Math.max(1, Math.round(sw * scale));
        c.height = Math.max(1, Math.round(sh * scale));
        const ctx = c.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(video, sx, sy, sw, sh, 0, 0, c.width, c.height);

        if (contrastBoost) {
            const imgData = ctx.getImageData(0, 0, c.width, c.height);
            const d = imgData.data;
            let minG = 255, maxG = 0;
            for (let i = 0; i < d.length; i += 32) {
                const g = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
                if (g < minG) minG = g;
                if (g > maxG) maxG = g;
            }
            const span = Math.max(36, maxG - minG);
            const invSpan = 255 / span;
            for (let i = 0; i < d.length; i += 4) {
                const g = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
                const normG = (g - minG) * invSpan;
                const boosted = normG > 142 ? 255 : (normG < 86 ? 0 : Math.max(0, Math.min(255, (normG - 120) * 2.1 + 128)));
                d[i] = d[i + 1] = d[i + 2] = boosted;
            }
            ctx.putImageData(imgData, 0, 0);
        }
        return c;
    }

    async function ensureLiveOcrWorker(silent = false) {
        if (liveOcrWorker) return liveOcrWorker;
        if (liveOcrWorkerPromise) return liveOcrWorkerPromise;
        if (typeof Tesseract === 'undefined' || !Tesseract.createWorker) return null;
        if (!silent) setLiveStatus('Đang nạp bộ quét siêu tốc...');
        liveOcrWorkerPromise = (async () => {
            try {
                const w = await Tesseract.createWorker('eng');
                await w.setParameters({
                    tessedit_pageseg_mode: '6',
                    tessedit_char_whitelist: '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-/:. '
                });
                liveOcrWorker = w;
                return w;
            } catch (e) {
                liveOcrWorkerPromise = null;
                return null;
            }
        })();
        return liveOcrWorkerPromise;
    }

    function triggerLiveHit(parsed) {
        if (liveHitLocked || !liveActive) return;
        liveHitLocked = true;
        playScanBeep();

        const reticle = document.getElementById('mLiveReticle');
        const tag = document.getElementById('mLiveDetectedTag');
        if (reticle) reticle.classList.add('is-found');
        if (tag) {
            tag.textContent = `✓ ${parsed.soPhieu || parsed.soThamChieu || 'Đã nhận phiếu'}`;
            tag.style.display = 'block';
        }
        setLiveStatus('Đã bắt được phiếu xuất!');

        const fullCanvas = grabLiveFrameCanvas(false, false, 960);
        const snapshotUrl = fullCanvas ? fullCanvas.toDataURL('image/jpeg', 0.80) : '';

        setTimeout(() => {
            stopLiveScanner();
            currentScanData = { ...parsed, previewUrl: snapshotUrl };
            setScanProgress(false);
            renderScanResultCard();
            renderScanMatches();
            toast(`Đã quét xong phiếu ${parsed.soPhieu || parsed.soThamChieu}!`, 'success');
        }, 140);
    }

    async function runLiveQrTick() {
        if (!liveActive || liveHitLocked) return;
        const video = document.getElementById('mLiveVideo');
        if (!video || video.readyState < 2) return;

        // 1. Native hardware-accelerated BarcodeDetector (< 15ms on Android Chrome — zero canvas copy!)
        if (liveBarcodeDetector) {
            try {
                const codes = await liveBarcodeDetector.detect(video);
                if (codes && codes.length > 0 && codes[0].rawValue) {
                    const parsed = parseQrOrBarcodePayload(codes[0].rawValue);
                    if (parsed) { triggerLiveHit(parsed); return; }
                }
            } catch (e) {}
        } else if (typeof jsQR === 'function') {
            // 2. Fast downscaled jsQR fallback (460px width = ~15ms per frame on iOS Safari / Desktop)
            try {
                const c = grabLiveFrameCanvas(true, false, 460);
                if (c) {
                    const ctx = c.getContext('2d', { willReadFrequently: true });
                    const imgData = ctx.getImageData(0, 0, c.width, c.height);
                    const qr = jsQR(imgData.data, imgData.width, imgData.height, { inversionAttempts: 'dontInvert' });
                    if (qr && qr.data) {
                        const parsed = parseQrOrBarcodePayload(qr.data);
                        if (parsed) { triggerLiveHit(parsed); return; }
                    }
                }
            } catch (e) {}
        }

        // 3. Continuous Real-Time Live OCR on 600px binarized reticle crop (non-blocking)
        if (!liveOcrBusy && typeof Tesseract !== 'undefined') {
            liveOcrBusy = true;
            (async () => {
                try {
                    const worker = await ensureLiveOcrWorker(false);
                    if (!worker || !liveActive || liveHitLocked) return;
                    setLiveStatus('⚡ Đang quét trực tiếp QR / Số phiếu...');

                    const c = grabLiveFrameCanvas(true, true, 600);
                    if (!c) return;
                    const res = await worker.recognize(c);
                    if (!liveActive || liveHitLocked) return;

                    const text = res?.data?.text || '';
                    if (!text.trim()) return;

                    // First: instant exact match against cached Google Sheet colL / colM
                    const cleanUpper = text.toUpperCase().replace(/[OoQ]/g, '0').replace(/[Il|]/g, '1');
                    const knownMap = getKnownSheetTokens();
                    let sheetHitPhieu = '';
                    let sheetHitRef = '';
                    for (const [tok, info] of knownMap.entries()) {
                        if (cleanUpper.includes(tok)) {
                            if (info.field === 'soPhieu' && !sheetHitPhieu) sheetHitPhieu = info.val;
                            if (info.field === 'soThamChieu' && !sheetHitRef) sheetHitRef = info.val;
                            if (sheetHitPhieu && sheetHitRef) break;
                        }
                    }

                    const parsed = parseDdcGoodsIssueText(text);
                    if (sheetHitPhieu) parsed.soPhieu = sheetHitPhieu;
                    if (sheetHitRef) parsed.soThamChieu = sheetHitRef;
                    parsed.method = 'Quét Camera Siêu Tốc (Live OCR)';

                    if (parsed.soPhieu || parsed.soThamChieu) {
                        triggerLiveHit(parsed);
                    }
                } catch (e) {
                    // ignore transient frame error
                } finally {
                    liveOcrBusy = false;
                }
            })();
        }
    }

    async function startLiveScanner() {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
            toast('Trình duyệt không hỗ trợ Camera trực tiếp (cần mở qua HTTPS hoặc localhost). Bạn có thể chọn ảnh có sẵn hoặc nhập tay.', 'warning');
            return;
        }

        const overlay = document.getElementById('mLiveScannerOverlay');
        const reticle = document.getElementById('mLiveReticle');
        const tag = document.getElementById('mLiveDetectedTag');
        if (reticle) reticle.classList.remove('is-found');
        if (tag) tag.style.display = 'none';

        overlay.classList.add('is-open');
        overlay.setAttribute('aria-hidden', 'false');
        setLiveStatus('Đang mở camera...');
        liveHitLocked = false;
        liveTorchOn = false;

        try {
            const stream = await navigator.mediaDevices.getUserMedia({
                video: {
                    facingMode: { ideal: liveFacingMode },
                    width: { ideal: 1280 },
                    height: { ideal: 720 }
                },
                audio: false
            });
            liveStream = stream;
            liveActive = true;

            const video = document.getElementById('mLiveVideo');
            video.srcObject = stream;
            await video.play();

            // Check flashlight / torch + continuous autofocus capability
            const track = stream.getVideoTracks()[0];
            const caps = track && typeof track.getCapabilities === 'function' ? track.getCapabilities() : {};
            if (caps && Array.isArray(caps.focusMode) && caps.focusMode.includes('continuous')) {
                track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {});
            }
            const torchBtn = document.getElementById('mBtnTorch');
            if (torchBtn) {
                torchBtn.style.display = caps && caps.torch ? 'inline-flex' : 'none';
                torchBtn.classList.remove('is-on');
            }

            // Init native BarcodeDetector if browser supports it
            if ('BarcodeDetector' in window && !liveBarcodeDetector) {
                try {
                    liveBarcodeDetector = new window.BarcodeDetector({
                        formats: ['qr_code', 'code_128', 'code_39', 'ean_13', 'data_matrix']
                    });
                } catch (e) {
                    liveBarcodeDetector = null;
                }
            }

            setLiveStatus('⚡ Đang quét trực tiếp QR / Số phiếu...');
            if (liveQrTimer) clearInterval(liveQrTimer);
            liveQrTimer = setInterval(runLiveQrTick, 80);
        } catch (err) {
            stopLiveScanner();
            toast('Không mở được camera: ' + (err.message || 'Vui lòng cấp quyền Camera'), 'danger');
        }
    }

    function stopLiveScanner() {
        liveActive = false;
        liveOcrBusy = false;
        if (liveQrTimer) {
            clearInterval(liveQrTimer);
            liveQrTimer = null;
        }
        if (liveStream) {
            liveStream.getTracks().forEach(t => { try { t.stop(); } catch (e) {} });
            liveStream = null;
        }
        const video = document.getElementById('mLiveVideo');
        if (video) video.srcObject = null;

        const overlay = document.getElementById('mLiveScannerOverlay');
        if (overlay) {
            overlay.classList.remove('is-open');
            overlay.setAttribute('aria-hidden', 'true');
        }
    }

    async function toggleTorch() {
        if (!liveStream) return;
        const track = liveStream.getVideoTracks()[0];
        if (!track) return;
        try {
            liveTorchOn = !liveTorchOn;
            await track.applyConstraints({ advanced: [{ torch: liveTorchOn }] });
            const btn = document.getElementById('mBtnTorch');
            if (btn) btn.classList.toggle('is-on', liveTorchOn);
        } catch (e) {
            toast('Thiết bị không hỗ trợ bật đèn pin.', 'warning');
        }
    }

    async function switchCamera() {
        liveFacingMode = liveFacingMode === 'environment' ? 'user' : 'environment';
        stopLiveScanner();
        await startLiveScanner();
    }

    async function captureLiveNow() {
        if (!liveActive) return;
        const fullCanvas = grabLiveFrameCanvas(false, false);
        if (!fullCanvas) {
            toast('Camera chưa sẵn sàng, vui lòng chờ 1 giây.', 'warning');
            return;
        }
        playScanBeep();
        const previewUrl = fullCanvas.toDataURL('image/jpeg', 0.90);
        stopLiveScanner();

        document.getElementById('mScanResultBox').style.display = 'none';
        setScanProgress(true, 20, 'Đang đọc toàn bộ tờ phiếu...', 'Trích xuất Số phiếu, Tham chiếu & Bảng vật tư');

        try {
            const geminiKey = (localStorage.getItem(GEMINI_KEY_STORAGE) || '').trim();
            let parsed = null;
            if (geminiKey) {
                setScanProgress(true, 48, 'Đang đọc phiếu bằng Gemini AI Vision...', 'Đọc toàn bộ thông tin & bảng vật tư');
                try {
                    parsed = await scanWithGeminiVision(geminiKey, previewUrl);
                } catch (aiErr) {
                    toast('Gemini AI lỗi (' + aiErr.message + '), chuyển sang OCR trên máy!', 'warning');
                }
            }
            if (!parsed) {
                parsed = await scanWithTesseractOcr(previewUrl);
            }
            currentScanData = { ...parsed, previewUrl };
            setScanProgress(false);
            renderScanResultCard();
            renderScanMatches();
        } catch (err) {
            setScanProgress(false);
            toast('Lỗi đọc phiếu: ' + err.message, 'danger');
        }
    }

    // ==================== HYBRID SCANNER (OCR MIỄN PHÍ + GEMINI AI VISION) ====================
    function setScanProgress(visible, pct = 15, title = '', sub = '') {
        const box = document.getElementById('mScanProgressBox');
        if (!box) return;
        box.style.display = visible ? 'block' : 'none';
        if (title) document.getElementById('mScanProgressTitle').textContent = title;
        if (sub) document.getElementById('mScanProgressSub').textContent = sub;
        const bar = document.getElementById('mScanProgressBar');
        if (bar) bar.style.width = `${Math.max(5, Math.min(100, pct))}%`;
    }

    function prepareCanvasFromFile(file, maxW = 1500, grayscaleBoost = false) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onerror = () => reject(new Error('Không đọc được file ảnh'));
            reader.onload = () => {
                const img = new Image();
                img.onerror = () => reject(new Error('Ảnh không hợp lệ'));
                img.onload = () => {
                    let scale = img.width > maxW ? (maxW / img.width) : 1;
                    if (grayscaleBoost && img.width < 1400) {
                        scale = Math.min(3, 1600 / Math.max(1, img.width));
                    }
                    const w = Math.max(1, Math.round(img.width * scale));
                    const h = Math.max(1, Math.round(img.height * scale));
                    const c = document.createElement('canvas');
                    c.width = w;
                    c.height = h;
                    const ctx = c.getContext('2d');
                    ctx.imageSmoothingEnabled = true;
                    ctx.imageSmoothingQuality = 'high';
                    ctx.drawImage(img, 0, 0, w, h);

                    if (grayscaleBoost) {
                        const imgData = ctx.getImageData(0, 0, w, h);
                        const d = imgData.data;
                        let minG = 255, maxG = 0;
                        for (let i = 0; i < d.length; i += 16) {
                            const g = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
                            if (g < minG) minG = g;
                            if (g > maxG) maxG = g;
                        }
                        const span = Math.max(40, maxG - minG);
                        for (let i = 0; i < d.length; i += 4) {
                            const g = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
                            const normG = ((g - minG) / span) * 255;
                            const boosted = Math.max(0, Math.min(255, (normG - 128) * 1.45 + 138));
                            d[i] = d[i + 1] = d[i + 2] = boosted;
                        }
                        ctx.putImageData(imgData, 0, 0);
                    }
                    resolve({ dataUrl: c.toDataURL('image/jpeg', 0.90), width: w, height: h });
                };
                img.src = reader.result;
            };
            reader.readAsDataURL(file);
        });
    }

    async function scanWithGeminiVision(apiKey, jpegDataUrl) {
        const base64 = jpegDataUrl.split(',')[1];
        const prompt = `Bạn là chuyên gia số hóa Phiếu Xuất Kho (Goods Issue Note) của Tập đoàn Đại Dũng.
Hãy đọc ảnh phiếu xuất kho này và trả về đúng JSON với cấu trúc:
{
  "soPhieu": "Số phiếu (No.), VD: 4900197427",
  "soThamChieu": "Số tham chiếu (Reference No.), VD: 103165",
  "ngay": "Ngày trên phiếu, VD: 09/12/2026",
  "donViNhan": "Đơn vị nhận",
  "duAn": "Đối tượng chi phí / Dự án",
  "noiDung": "Nội dung giao dịch",
  "items": [
    { "code": "Mã hàng", "name": "Tên hàng", "batch": "Lô/Batch", "unit": "ĐVT", "qty": "Số lượng", "altUnit": "ĐVT quy đổi", "altQty": "SL quy đổi", "note": "Ghi chú" }
  ]
}
Chỉ trả về JSON hợp lệ, để chuỗi rỗng "" nếu mục nào không có trên phiếu.`;

        const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`;
        const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                contents: [{
                    parts: [
                        { text: prompt },
                        { inline_data: { mime_type: 'image/jpeg', data: base64 } }
                    ]
                }],
                generationConfig: { responseMimeType: 'application/json', temperature: 0.1 }
            })
        });
        if (!res.ok) throw new Error(`Gemini HTTP ${res.status}`);
        const json = await res.json();
        const rawText = json?.candidates?.[0]?.content?.parts?.[0]?.text || '';
        const parsed = JSON.parse(rawText);
        return {
            soPhieu: String(parsed.soPhieu || '').trim(),
            soThamChieu: String(parsed.soThamChieu || '').trim(),
            ngay: String(parsed.ngay || '').trim(),
            donViNhan: String(parsed.donViNhan || '').trim(),
            duAn: String(parsed.duAn || '').trim(),
            noiDung: String(parsed.noiDung || '').trim(),
            items: Array.isArray(parsed.items) ? parsed.items : [],
            method: 'Gemini AI Vision'
        };
    }

    function parseDdcGoodsIssueText(rawText) {
        const text = String(rawText || '');
        const norm = stripAccents(text);
        const fixDigits = (s) => String(s || '').replace(/[OoQ]/g, '0').replace(/[Il|]/g, '1').replace(/\s+/g, '');

        let soPhieu = '';
        const mPhieu = norm.match(/(?:so\s*phieu|no\.?)[^A-Z0-9\n]{0,14}([0-9OoIl\s]{7,15})/i);
        if (mPhieu) {
            const cand = fixDigits(mPhieu[1]);
            if (/^\d{7,12}$/.test(cand)) soPhieu = cand;
        }
        if (!soPhieu) {
            const mSap = text.match(/(?:^|\D)((?:49|50)\d[\d\s]{7,9})(?:\D|$)/);
            if (mSap) soPhieu = fixDigits(mSap[1]).slice(0, 10);
        }

        let soThamChieu = '';
        const mRef = norm.match(/(?:so\s*tham\s*chieu|reference\s*no\.?)[^A-Z0-9\n]{0,16}([A-Z0-9\-\/\s]{4,16})/i);
        if (mRef) {
            const candRef = mRef[1].trim().split(/\s+/)[0];
            if (candRef && /\d{4,}/.test(fixDigits(candRef))) soThamChieu = fixDigits(candRef);
        }

        let ngay = '';
        const mDate = text.match(/\b(\d{1,2}[\/\-]\d{1,2}[\/\-]20\d{2})\b/);
        if (mDate) ngay = mDate[1];

        const grabLineAfter = (re) => {
            const lines = text.split(/\r?\n/);
            for (const ln of lines) {
                const nln = stripAccents(ln);
                const m = nln.match(re);
                if (m) {
                    const idx = ln.indexOf(':');
                    if (idx !== -1 && ln.slice(idx + 1).trim()) return ln.slice(idx + 1).trim();
                    return ln.replace(re, '').trim();
                }
            }
            return '';
        };
        const donViNhan = grabLineAfter(/(?:don\s*vi\s*nhan|receiving\s*party)/i);
        const duAn = grabLineAfter(/(?:doi\s*tuong\s*chi\s*phi|cost\s*object)/i);
        const noiDung = grabLineAfter(/(?:noi\s*dung|transaction\s*description)/i);

        const codeMatches = Array.from(new Set(text.match(/\b(?:10|14|16|60)\d{6}\b/g) || []));
        const items = codeMatches.map(code => {
            const line = text.split(/\r?\n/).find(l => l.includes(code)) || '';
            return { code, name: line.replace(code, '').trim().slice(0, 60), batch: '', unit: '', qty: '' };
        });

        return { soPhieu, soThamChieu, ngay, donViNhan, duAn, noiDung, items, rawOcrText: text.trim(), method: 'OCR Miễn Phí (Trên máy)' };
    }

    async function scanWithTesseractOcr(boostedDataUrl) {
        if (typeof Tesseract === 'undefined') {
            throw new Error('Thư viện OCR đang tải, vui lòng thử lại sau 2 giây.');
        }
        const res = await Tesseract.recognize(boostedDataUrl, 'vie+eng', {
            logger: (m) => {
                if (m.status === 'recognizing text') {
                    const pct = 35 + Math.round((m.progress || 0) * 60);
                    setScanProgress(true, pct, 'Đang đọc chữ trên Phiếu Xuất Kho...', `Tiến độ OCR: ${Math.round((m.progress || 0) * 100)}%`);
                } else if (m.status) {
                    setScanProgress(true, 25, 'Đang khởi tạo bộ nhận dạng OCR...', 'Tải gói ngôn ngữ Việt / Anh (chỉ 1 lần đầu)');
                }
            }
        });
        return parseDdcGoodsIssueText(res?.data?.text || '');
    }

    async function onImageSelected(event) {
        const file = event.target.files && event.target.files[0];
        event.target.value = '';
        if (!file) return;

        document.getElementById('mScanResultBox').style.display = 'none';
        setScanProgress(true, 12, 'Đang xử lý ảnh chụp...', 'Tối ưu độ nét tờ phiếu xuất');

        try {
            const preview = await prepareCanvasFromFile(file, 1400, false);
            const geminiKey = (localStorage.getItem(GEMINI_KEY_STORAGE) || '').trim();
            let parsed = null;

            if (geminiKey) {
                setScanProgress(true, 45, 'Đang đọc phiếu bằng Gemini AI Vision...', 'Trích xuất Số phiếu, Tham chiếu & Bảng vật tư');
                try {
                    parsed = await scanWithGeminiVision(geminiKey, preview.dataUrl);
                } catch (aiErr) {
                    toast('Gemini AI lỗi (' + aiErr.message + '), tự động chuyển sang OCR trên máy!', 'warning');
                }
            }

            if (!parsed) {
                setScanProgress(true, 22, 'Đang tăng tương phản ảnh...', 'Chuẩn bị quét OCR miễn phí trên máy');
                const boosted = await prepareCanvasFromFile(file, 1500, true);
                parsed = await scanWithTesseractOcr(boosted.dataUrl);
            }

            currentScanData = { ...parsed, previewUrl: preview.dataUrl };
            setScanProgress(false);
            renderScanResultCard();
            renderScanMatches();
        } catch (err) {
            setScanProgress(false);
            toast('Lỗi quét ảnh: ' + err.message, 'danger');
        }
    }

    function renderScanResultCard() {
        if (!currentScanData) return;
        document.getElementById('mScanResultBox').style.display = 'block';
        document.getElementById('mScanThumb').src = currentScanData.previewUrl || '';
        document.getElementById('mLightboxImg').src = currentScanData.previewUrl || '';
        document.getElementById('mScanMethodTag').innerHTML = `<i class="fa-solid fa-circle-check"></i> ${escapeHtml(currentScanData.method || 'Đã quét')}`;
        document.getElementById('mScannedPhieu').value = currentScanData.soPhieu || '';
        document.getElementById('mScannedRef').value = currentScanData.soThamChieu || '';

        const grid = document.getElementById('mScannedInfoGrid');
        grid.innerHTML = `
            <div class="m-info-cell"><small>Ngày phiếu</small><strong>${escapeHtml(currentScanData.ngay || '-')}</strong></div>
            <div class="m-info-cell"><small>Đơn vị nhận</small><strong>${escapeHtml(currentScanData.donViNhan || '-')}</strong></div>
            <div class="m-info-cell span-2"><small>Đối tượng chi phí / Dự án</small><strong>${escapeHtml(currentScanData.duAn || '-')}</strong></div>
            ${currentScanData.noiDung ? `<div class="m-info-cell span-2"><small>Nội dung</small><strong>${escapeHtml(currentScanData.noiDung)}</strong></div>` : ''}
        `;
    }

    function findMatchingProgressGroups(soPhieu, soThamChieu, scannedItems = []) {
        const groups = Object.values(buildProgressGroups());
        const pClean = stripAccents(soPhieu || '').trim().toLowerCase();
        const rClean = stripAccents(soThamChieu || '').trim().toLowerCase();

        let matches = [];
        if (pClean || rClean) {
            matches = groups.filter(g => {
                const gL = stripAccents(g.colL).toLowerCase();
                const gM = stripAccents(g.colM).toLowerCase();
                const hitP = pClean && (gL.includes(pClean) || pClean.includes(gL) || gM.includes(pClean));
                const hitR = rClean && (gM.includes(rClean) || rClean.includes(gM) || gL.includes(rClean));
                return hitP || hitR;
            });
        }

        if (matches.length === 0 && scannedItems.length > 0) {
            const codes = new Set(scannedItems.map(i => String(i.code || '').trim()).filter(Boolean));
            if (codes.size > 0) {
                matches = groups.filter(g => g.items.some(it => codes.has(String(it.code || '').trim())));
            }
        }
        return matches;
    }

    function renderScanMatches() {
        const container = document.getElementById('mScanMatchContainer');
        if (!container || !currentScanData) return;

        const soPhieu = (document.getElementById('mScannedPhieu')?.value || '').trim();
        const soThamChieu = (document.getElementById('mScannedRef')?.value || '').trim();
        const matches = findMatchingProgressGroups(soPhieu, soThamChieu, currentScanData.items || []);

        let html = '';
        if (matches.length > 0) {
            html += `<div class="m-match-banner ok">
                <i class="fa-solid fa-circle-check"></i>
                <span>Đã khớp <strong>${matches.length} phiếu</strong> trong Tiến Độ Cấp Thép! Bấm vào phiếu bên dưới để chọn loại thép &amp; số lượng xuất:</span>
            </div>`;
            html += `<div class="m-ticket-list">${matches.slice(0, 12).map(renderTicketCardHtml).join('')}</div>`;
        } else {
            html += `<div class="m-match-banner warn">
                <i class="fa-solid fa-triangle-exclamation"></i>
                <span>Chưa tìm thấy phiếu <strong>${escapeHtml(soPhieu || soThamChieu || '(trống)')}</strong> trong sheet Tiến Độ Cấp Thép. Bạn có thể sửa lại Số phiếu/Lệnh ở trên rồi bấm <b>Đối chiếu</b>, hoặc chọn từ tab <b>Phiếu Cấp</b>.</span>
            </div>`;
        }

        if (currentScanData.items && currentScanData.items.length > 0) {
            html += `<div class="m-card mt-2">
                <div class="m-card-label"><i class="fa-solid fa-receipt text-brand"></i> Vật tư đọc được từ tờ phiếu giấy (${currentScanData.items.length} dòng)</div>
                ${currentScanData.items.map((it, idx) => `
                    <div class="m-alloc-row">
                        <div style="min-width:0;">
                            <div class="m-alloc-loc m-mono">${idx + 1}. ${escapeHtml(it.code || '-')}</div>
                            <div class="m-alloc-meta">${escapeHtml(it.name || '-')} ${it.batch ? `· Lô: ${escapeHtml(it.batch)}` : ''}</div>
                        </div>
                        <div class="text-end m-mono" style="font-weight:800; color:var(--m-brand); white-space:nowrap;">
                            ${escapeHtml(String(it.qty || '-'))} ${escapeHtml(it.unit || '')}
                        </div>
                    </div>
                `).join('')}
            </div>`;
        }
        container.innerHTML = html;
    }

    function reMatchScannedTicket() {
        renderScanMatches();
        const soPhieu = (document.getElementById('mScannedPhieu')?.value || '').trim();
        const soThamChieu = (document.getElementById('mScannedRef')?.value || '').trim();
        const matches = findMatchingProgressGroups(soPhieu, soThamChieu, currentScanData ? currentScanData.items : []);
        if (matches.length === 1) openTicketDetail(matches[0].key);
    }

    function lookupManualDoc() {
        const q = (document.getElementById('mQuickDocInput')?.value || '').trim();
        if (!q) { toast('Vui lòng nhập Số phiếu hoặc Số tham chiếu!', 'warning'); return; }
        const matches = findMatchingProgressGroups(q, q, []);
        if (matches.length === 1) {
            openTicketDetail(matches[0].key);
        } else if (matches.length > 1) {
            document.getElementById('mTicketSearch').value = q;
            ticketFilterMode = 'ALL';
            document.querySelectorAll('#mTicketFilterPills .m-pill').forEach(b => b.classList.toggle('is-active', b.getAttribute('data-status') === 'ALL'));
            switchTab('tickets');
            toast(`Tìm thấy ${matches.length} phiếu khớp "${q}"`, 'info');
        } else {
            toast(`Không tìm thấy phiếu "${q}" trong Tiến Độ Cấp!`, 'warning');
        }
    }

    function resetScan() {
        currentScanData = null;
        document.getElementById('mScanResultBox').style.display = 'none';
        document.getElementById('mScanMatchContainer').innerHTML = '';
    }

    function toggleFullPreview() {
        const lb = document.getElementById('mLightbox');
        if (lb) lb.style.display = 'flex';
    }

    // ==================== CHI TIẾT PHIẾU & CHỌN LOẠI THÉP / SL XUẤT ====================
    function openTicketDetail(groupKey) {
        activeGroupKey = groupKey;
        detailDrafts.clear();
        renderTicketDetail(groupKey, false);
        switchTab('detail');
    }

    function closeTicketDetail() {
        if (getDirtyUpdates().length > 0) {
            if (!confirm('Bạn có thay đổi số lượng xuất chưa lưu lên Google Sheet. Vẫn quay lại?')) return;
        }
        switchTab(previousTab || 'scan');
    }

    function getDraft(item) {
        if (!detailDrafts.has(item.uniqueKey)) {
            const cleanO = (item.colO || '').replace(/\[SL:\s*(\d+(?:\.\d+)?)]/g, '').trim();
            const mQty = (item.manualQty !== null && item.manualQty !== undefined && item.manualQty > 0) ? parseFloat(item.manualQty) : null;
            detailDrafts.set(item.uniqueKey, {
                progQty: parseFloat(item.progQty) || 0,
                colO: cleanO,
                colP: String(item.colP || '').trim(),
                manualQty: mQty,
                origProgQty: parseFloat(item.progQty) || 0,
                origColO: cleanO,
                origColP: String(item.colP || '').trim(),
                origManualQty: mQty,
                item
            });
        }
        return detailDrafts.get(item.uniqueKey);
    }

    function isDraftDirty(d) {
        return d.progQty !== d.origProgQty || d.colO !== d.origColO || d.colP !== d.origColP || d.manualQty !== d.origManualQty;
    }

    function getDirtyUpdates() {
        const updates = [];
        detailDrafts.forEach((d, uniqueKey) => {
            if (!isDraftDirty(d)) return;
            let historyLog = null;
            const diff = roundQty(d.progQty - d.origProgQty, 3);
            if (diff !== 0) {
                const now = new Date();
                const timeStr = ('0' + now.getDate()).slice(-2) + '/' + ('0' + (now.getMonth() + 1)).slice(-2) + '/' + now.getFullYear() + ' ' + ('0' + now.getHours()).slice(-2) + ':' + ('0' + now.getMinutes()).slice(-2);
                historyLog = `${timeStr} ${diff > 0 ? `(+${diff})` : `(${diff})`}`;
            }
            const it = d.item;
            updates.push({
                uniqueKey,
                colL: it.colL || '',
                colM: it.colM || '',
                code: it.code || '',
                spec: it.spec || '',
                name: it.name || '',
                project: it.project || '',
                progQty: d.progQty,
                colO: d.colO,
                colP: d.colP,
                manualQty: d.manualQty,
                historyLog
            });
        });
        return updates;
    }

    function updateStickySaveBar() {
        const bar = document.getElementById('mStickySaveBar');
        const lbl = document.getElementById('mDirtyCountLbl');
        if (!bar) return;
        const dirty = getDirtyUpdates();
        if (activeTab === 'detail' && dirty.length > 0) {
            bar.style.display = 'flex';
            if (lbl) lbl.textContent = `${dirty.length} mã vật tư đã thay đổi`;
        } else {
            bar.style.display = 'none';
        }
    }

    function renderTicketDetail(groupKey, keepDrafts = false) {
        const groups = buildProgressGroups();
        const g = groups[groupKey];
        if (!g) {
            toast('Không tìm thấy dữ liệu phiếu này.', 'warning');
            switchTab('tickets');
            return;
        }
        if (!keepDrafts) detailDrafts.clear();

        const badgesEl = document.getElementById('mDetailHeaderBadges');
        if (badgesEl) {
            badgesEl.innerHTML = `<span class="m-status-badge ${g.hasOver ? 'over' : (!g.hasMissing ? 'done' : 'pending')}">${g.hasOver ? 'Cấp Dư' : (!g.hasMissing ? 'Hoàn thành' : 'Đang cấp')}</span>`;
        }

        const heroEl = document.getElementById('mDetailHero');
        if (heroEl) {
            heroEl.innerHTML = `
                <div class="m-tc-phieu m-mono" style="font-size:1.05rem;">Phiếu: ${escapeHtml(g.colL)}</div>
                <div class="m-tc-sub mt-1">Số lệnh / Tham chiếu: <strong>${escapeHtml(g.colM)}</strong> · Ngày: <strong>${escapeHtml(g.date)}</strong></div>
                <div class="m-tc-proj mt-1" style="margin-bottom:0;"><i class="fa-regular fa-building"></i> ${escapeHtml(g.project || '-')}</div>
            `;
        }

        const listEl = document.getElementById('mDetailItemList');
        const html = g.items.map(item => {
            const d = getDraft(item);
            const virtItem = { ...item, progQty: d.progQty, manualQty: d.manualQty };
            const m = getProgressItemMetrics(virtItem);
            const dirty = isDraftDirty(d);
            const statusCls = m.isOver ? 'over' : (!m.isMissing && m.maxInputQty > 0 ? 'done' : 'pending');
            const statusTxt = m.isOver ? 'Cấp Dư' : (!m.isMissing && m.maxInputQty > 0 ? 'Hoàn thành' : 'Chưa xong');
            const safeKey = escapeJsStr(item.uniqueKey);

            const manualCtrlHtml = !m.hasConversion
                ? `<div class="m-ctrl-grp">
                        <label>Quy đổi SL (${escapeHtml(m.inputUnit)})</label>
                        <input type="number" class="m-input m-input-sm m-mono" value="${d.manualQty || ''}" placeholder="Nhập SL..." onchange="MobileApp.onManualQtyChange('${safeKey}', this.value)">
                   </div>`
                : `<div class="m-ctrl-grp">
                        <label>Quy đổi SL</label>
                        <div class="m-input m-input-sm" style="display:flex;align-items:center;color:var(--m-emerald);background:#ecfdf5;border-color:rgba(5,150,105,0.25);">Có sẵn (${fmt(m.reqPcs)} ${escapeHtml(m.inputUnit)})</div>
                   </div>`;

            return `<div class="m-item-card ${dirty ? 'is-dirty' : ''}" data-search="${escapeHtml(stripAccents(`${item.code} ${item.name} ${item.spec}`).toLowerCase())}">
                <div class="m-item-top">
                    <span class="m-code-pill">${escapeHtml(item.code)}</span>
                    <span class="m-status-badge ${statusCls}">${statusTxt}</span>
                </div>
                <div class="m-item-name">${escapeHtml(item.name)}</div>
                <div class="m-item-spec">
                    <span><i class="fa-solid fa-tag"></i> Batch: <strong>${escapeHtml(item.spec || '-')}</strong></span>
                    ${item.lastUpdated ? `<span><i class="fa-regular fa-clock"></i> ${escapeHtml(item.lastUpdated)}</span>` : ''}
                </div>
                <div class="m-item-metrics">
                    <div><small>Yêu cầu (KG)</small><strong>${fmt(m.baseKg)}</strong></div>
                    <div><small>Yêu cầu (${escapeHtml(m.inputUnit)})</small><strong class="text-brand">${fmt(m.maxInputQty)}</strong></div>
                    <div><small>Đã cấp</small><strong class="${m.isOver ? 'text-danger' : (statusCls === 'done' ? 'text-emerald' : 'text-amber')}">${fmt(d.progQty)}</strong></div>
                </div>
                <div class="m-item-controls">
                    ${manualCtrlHtml}
                    <div class="m-ctrl-grp">
                        <label>Vị trí Xưởng</label>
                        <input type="text" class="m-input m-input-sm" value="${escapeHtml(d.colO)}" placeholder="VD: Xưởng 1..." onchange="MobileApp.onColOChange('${safeKey}', this.value)">
                    </div>
                </div>
                <button type="button" class="m-loc-btn ${d.colP ? 'has-loc' : ''}" onclick="MobileApp.openAllocSheet('${safeKey}')">
                    <span><i class="fa-solid fa-boxes-stacked"></i> Chọn Vị Trí Xuất &amp; SL</span>
                    <span class="m-loc-btn-val m-mono">${escapeHtml(d.colP || 'Chưa phân bổ')}</span>
                </button>
            </div>`;
        }).join('');

        listEl.innerHTML = html;
        updateStickySaveBar();
    }

    function filterDetailItems() {
        const q = stripAccents((document.getElementById('mDetailItemSearch')?.value || '').trim()).toLowerCase();
        document.querySelectorAll('#mDetailItemList .m-item-card').forEach(card => {
            const hay = card.getAttribute('data-search') || '';
            card.style.display = (!q || hay.includes(q)) ? '' : 'none';
        });
    }

    function onColOChange(uniqueKey, val) {
        const d = detailDrafts.get(uniqueKey);
        if (!d) return;
        d.colO = String(val || '').trim();
        renderTicketDetail(activeGroupKey, true);
    }

    function onManualQtyChange(uniqueKey, val) {
        const d = detailDrafts.get(uniqueKey);
        if (!d) return;
        const n = parseFloat(val);
        d.manualQty = (!isNaN(n) && n > 0) ? n : null;
        renderTicketDetail(activeGroupKey, true);
    }

    // ==================== BOTTOM SHEET PHÂN BỔ VỊ TRÍ XUẤT KHO ====================
    function openAllocSheet(uniqueKey) {
        const d = detailDrafts.get(uniqueKey);
        if (!d) return;
        currentAllocKey = uniqueKey;
        const item = d.item;
        const m = getProgressItemMetrics({ ...item, progQty: d.progQty, manualQty: d.manualQty });
        const requiredQty = m.maxInputQty;

        let transferredIn = 0, transferredOut = 0;
        const allocatedMap = {};
        if (d.colP) {
            let mt;
            const rIn = /\[Nhận bù\s+([\d.]+)/g, rOut = /\[Đã bù\s+([\d.]+)/g;
            while ((mt = rIn.exec(d.colP)) !== null) transferredIn += parseFloat(mt[1]);
            while ((mt = rOut.exec(d.colP)) !== null) transferredOut += parseFloat(mt[1]);
            d.colP.split('|').forEach(p => {
                const match = p.match(/(.+?)\s*\(\s*(\d+(?:\.\d+)?)\s*\)/);
                if (match && !p.includes('[Nhận bù') && !p.includes('[Đã bù')) {
                    const locName = match[1].trim();
                    allocatedMap[locName] = (allocatedMap[locName] || 0) + parseFloat(match[2]);
                }
            });
        }
        const netTransfer = transferredIn - transferredOut;
        currentAllocMaxQty = Math.max(0, roundQty(requiredQty - netTransfer, 3));

        document.getElementById('mAllocTitle').textContent = `${item.code} · ${item.name}`;
        document.getElementById('mAllocReqQty').textContent = `${fmt(currentAllocMaxQty)} ${m.inputUnit}`;

        const shownLocs = new Set();
        let rowsHtml = '';
        const matchingStock = (rawActualInvData || []).filter(s => String(s.code || '').trim() === String(item.code || '').trim());

        matchingStock.forEach((s, idx) => {
            const loc = String(s.location || '').trim();
            if (!loc) return;
            const prefill = !shownLocs.has(loc) ? (allocatedMap[loc] || 0) : 0;
            shownLocs.add(loc);
            rowsHtml += `<div class="m-alloc-row">
                <div style="min-width:0;">
                    <div class="m-alloc-loc"><i class="fa-solid fa-location-dot text-brand"></i> ${escapeHtml(loc)}</div>
                    <div class="m-alloc-meta">Tồn: <strong class="text-emerald">${fmt(s.qty || 0)}</strong> · ${escapeHtml(s.batch || '-')} · ${escapeHtml(s.project || '-')}</div>
                </div>
                <div class="m-stepper">
                    <button type="button" class="m-step-btn" onclick="MobileApp.stepAlloc('mAllocInp_${idx}', -1)">−</button>
                    <input type="number" id="mAllocInp_${idx}" class="m-step-inp m-alloc-inp" data-loc="${escapeHtml(loc)}" data-orig="${prefill}" value="${prefill}" min="0" step="any" oninput="MobileApp.recalcAllocSheet()">
                    <button type="button" class="m-step-btn" onclick="MobileApp.stepAlloc('mAllocInp_${idx}', 1)">+</button>
                </div>
            </div>`;
        });

        Object.keys(allocatedMap).forEach((loc, idx) => {
            if (shownLocs.has(loc)) return;
            const prefill = allocatedMap[loc] || 0;
            rowsHtml += `<div class="m-alloc-row">
                <div style="min-width:0;">
                    <div class="m-alloc-loc"><i class="fa-solid fa-location-dot text-brand"></i> ${escapeHtml(loc)}</div>
                    <div class="m-alloc-meta">Vị trí nhập tay trước đó</div>
                </div>
                <div class="m-stepper">
                    <button type="button" class="m-step-btn" onclick="MobileApp.stepAlloc('mAllocOld_${idx}', -1)">−</button>
                    <input type="number" id="mAllocOld_${idx}" class="m-step-inp m-alloc-inp" data-loc="${escapeHtml(loc)}" data-orig="${prefill}" value="${prefill}" min="0" step="any" oninput="MobileApp.recalcAllocSheet()">
                    <button type="button" class="m-step-btn" onclick="MobileApp.stepAlloc('mAllocOld_${idx}', 1)">+</button>
                </div>
            </div>`;
        });

        const bayDatalistOpts = [];
        for (let i = 1; i <= 13; i++) { bayDatalistOpts.push(`A1-${i}`, `A2-${i}`); }
        for (let i = 1; i <= 10; i++) { bayDatalistOpts.push(`B-${i}`, `B2-${i}`); }
        bayDatalistOpts.push('REMAIN');
        rowsHtml += `<datalist id="mYardBayList">${bayDatalistOpts.map(b => `<option value="${b}"></option>`).join('')}</datalist>
        <div class="m-alloc-row" style="background:#fff7ed; border-color:rgba(249,115,22,0.35);">
            <div style="flex:1; min-width:0;">
                <input type="text" id="mAllocNewLoc" list="mYardBayList" class="m-input m-input-sm" placeholder="Nhập vị trí xuất (VD: A1-1)...">
            </div>
            <div class="m-stepper">
                <input type="number" id="mAllocNewQty" class="m-step-inp" placeholder="SL" min="0" step="any" oninput="MobileApp.recalcAllocSheet()">
                <button type="button" class="m-btn-primary m-btn-sm" onclick="MobileApp.fillRemainingAlloc()" title="Điền đủ SL còn thiếu">Đủ</button>
            </div>
        </div>`;

        const logs = item.historyLogs || [];
        if (logs.length > 0) {
            rowsHtml += `<div class="m-card-label mt-2"><i class="fa-solid fa-clock-rotate-left text-brand"></i> Lịch Sử Xuất Kho (${logs.length})</div>`;
            rowsHtml += [...logs].reverse().map(lg => `<div class="m-alloc-meta" style="padding:5px 8px;border-bottom:1px solid var(--m-border);">${escapeHtml(lg)}</div>`).join('');
        }

        document.getElementById('mAllocBody').innerHTML = rowsHtml;
        recalcAllocSheet();

        document.getElementById('mAllocBackdrop').classList.add('is-open');
        const allocSheet = document.getElementById('mAllocSheet');
        allocSheet.classList.add('is-open');
        allocSheet.setAttribute('aria-hidden', 'false');
    }

    function stepAlloc(inputId, delta) {
        const el = document.getElementById(inputId);
        if (!el) return;
        el.value = Math.max(0, roundQty((parseFloat(el.value) || 0) + delta, 3));
        recalcAllocSheet();
    }

    function fillRemainingAlloc() {
        let sumExisting = 0;
        document.querySelectorAll('#mAllocBody .m-alloc-inp').forEach(inp => { sumExisting += (parseFloat(inp.value) || 0); });
        const rem = Math.max(0, roundQty(currentAllocMaxQty - sumExisting, 3));
        const newQtyEl = document.getElementById('mAllocNewQty');
        if (newQtyEl) newQtyEl.value = rem;
        recalcAllocSheet();
    }

    function recalcAllocSheet() {
        let total = 0;
        document.querySelectorAll('#mAllocBody .m-alloc-inp').forEach(inp => { total += (parseFloat(inp.value) || 0); });
        const newQ = parseFloat(document.getElementById('mAllocNewQty')?.value) || 0;
        total = roundQty(total + newQ, 3);

        const selEl = document.getElementById('mAllocSelectedQty');
        const warnEl = document.getElementById('mAllocOverWarn');
        if (selEl) {
            selEl.textContent = fmt(total);
            selEl.className = `m-mono ${total > currentAllocMaxQty && currentAllocMaxQty > 0 ? 'text-danger' : 'text-emerald'}`;
        }
        if (warnEl) warnEl.style.display = (total > currentAllocMaxQty && currentAllocMaxQty > 0) ? 'block' : 'none';
    }

    function confirmAllocSheet() {
        const d = detailDrafts.get(currentAllocKey);
        if (!d) { closeAllocSheet(); return; }

        let additional = 0;
        let hasChange = false;
        const locMap = {};

        document.querySelectorAll('#mAllocBody .m-alloc-inp').forEach(inp => {
            const val = parseFloat(inp.value) || 0;
            const orig = parseFloat(inp.getAttribute('data-orig')) || 0;
            if (val !== orig) { additional += (val - orig); hasChange = true; }
            if (val > 0) {
                const loc = inp.getAttribute('data-loc').trim();
                locMap[loc] = roundQty((locMap[loc] || 0) + val, 3);
            }
        });

        const newLoc = (document.getElementById('mAllocNewLoc')?.value || '').trim().toUpperCase();
        const newQty = parseFloat(document.getElementById('mAllocNewQty')?.value) || 0;
        if (newQty > 0) {
            additional += newQty;
            hasChange = true;
            const finalLoc = newLoc || 'Chưa rõ';
            locMap[finalLoc] = roundQty((locMap[finalLoc] || 0) + newQty, 3);
        }

        if (hasChange) {
            const oldNotes = [];
            if (d.colP) {
                d.colP.split('|').forEach(p => {
                    if (p.includes('[Nhận bù') || p.includes('[Đã bù')) oldNotes.push(p.trim());
                });
            }
            const locStrs = Object.keys(locMap).map(l => `${l} (${locMap[l]})`);
            d.colP = [...locStrs, ...oldNotes].join(' | ');
            d.progQty = Math.max(0, roundQty(d.progQty + additional, 3));
            renderTicketDetail(activeGroupKey, true);
        }
        closeAllocSheet();
    }

    function closeAllocSheet() {
        document.getElementById('mAllocBackdrop').classList.remove('is-open');
        const allocSheet = document.getElementById('mAllocSheet');
        allocSheet.classList.remove('is-open');
        allocSheet.setAttribute('aria-hidden', 'true');
    }

    // ==================== PIN & LƯU TIẾN ĐỘ LÊN GOOGLE SHEET ====================
    function requestSaveProgress() {
        if (getDirtyUpdates().length === 0) {
            toast('Chưa có thay đổi nào để lưu.', 'info');
            return;
        }
        if (isPinAuthenticated) { executeSaveProgress(); return; }
        document.getElementById('mPinError').style.display = 'none';
        document.getElementById('mPinInput').value = '';
        document.getElementById('mPinBackdrop').classList.add('is-open');
        const pinSheet = document.getElementById('mPinSheet');
        pinSheet.classList.add('is-open');
        pinSheet.setAttribute('aria-hidden', 'false');
        setTimeout(() => document.getElementById('mPinInput').focus(), 220);
    }

    function closePinModal() {
        document.getElementById('mPinBackdrop').classList.remove('is-open');
        const pinSheet = document.getElementById('mPinSheet');
        pinSheet.classList.remove('is-open');
        pinSheet.setAttribute('aria-hidden', 'true');
    }

    function verifyPinAndSave() {
        const pin = document.getElementById('mPinInput').value;
        if (pin === window.APP_CONFIG.CORRECT_PASSWORD) {
            isPinAuthenticated = true;
            closePinModal();
            executeSaveProgress();
        } else {
            document.getElementById('mPinError').style.display = 'block';
            document.getElementById('mPinInput').select();
        }
    }

    async function executeSaveProgress() {
        const updates = getDirtyUpdates();
        if (updates.length === 0) return;

        const btn = document.getElementById('btnMobileSaveProgress');
        const origHtml = btn.innerHTML;
        btn.disabled = true;
        btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Đang lưu...';

        try {
            const res = await SteelAPI.postAction('saveProgress', { updates });
            const now = new Date();
            const ts = ('0' + now.getDate()).slice(-2) + '/' + ('0' + (now.getMonth() + 1)).slice(-2) + '/' + now.getFullYear() + ' ' + ('0' + now.getHours()).slice(-2) + ':' + ('0' + now.getMinutes()).slice(-2);

            updates.forEach(u => {
                const item = rawProgressData.find(r => r.uniqueKey === u.uniqueKey);
                if (item) {
                    item.progQty = u.progQty;
                    item.colO = u.colO;
                    item.colP = u.colP;
                    item.manualQty = u.manualQty;
                    item.lastUpdated = ts;
                    if (u.historyLog) item.historyLogs = [...(item.historyLogs || []), u.historyLog];
                }
            });

            await persistCache();
            detailDrafts.clear();
            updateOpenTicketsBadge();
            renderTicketDetail(activeGroupKey, false);
            toast(res.mode === 'LIVE' ? 'Đã lưu Tiến Độ Cấp Thép lên Google Sheet!' : 'Đã lưu cục bộ thành công!', 'success');
            if (res.mode === 'LIVE') refreshData(false);
        } catch (err) {
            toast('Lưu thất bại: ' + err.message, 'danger');
        } finally {
            btn.disabled = false;
            btn.innerHTML = origHtml;
        }
    }

    // ==================== CÀI ĐẶT & PWA INSTALL ====================
    function saveGeminiKey() {
        const val = (document.getElementById('mGeminiKeyInput')?.value || '').trim();
        if (val) localStorage.setItem(GEMINI_KEY_STORAGE, val);
        else localStorage.removeItem(GEMINI_KEY_STORAGE);
        updateEngineBadge();
        toast(val ? 'Đã bật chế độ Gemini AI Vision!' : 'Đã chuyển về OCR miễn phí trên máy.', 'success');
    }

    function clearGeminiKey() {
        localStorage.removeItem(GEMINI_KEY_STORAGE);
        const inp = document.getElementById('mGeminiKeyInput');
        if (inp) inp.value = '';
        updateEngineBadge();
        toast('Đã xóa Gemini Key (dùng OCR miễn phí trên máy).', 'info');
    }

    function saveApiUrl() {
        const val = (document.getElementById('mApiUrlInput')?.value || '').trim();
        if (val) localStorage.setItem('STEEL_APP_API_URL', val);
        else localStorage.removeItem('STEEL_APP_API_URL');
        toast('Đã lưu đường dẫn Google Sheet API!', 'success');
        refreshData(true);
    }

    async function triggerInstallPwa() {
        if (!deferredInstallPrompt) return;
        deferredInstallPrompt.prompt();
        await deferredInstallPrompt.userChoice;
        deferredInstallPrompt = null;
        const btn = document.getElementById('btnInstallPwa');
        if (btn) btn.style.display = 'none';
    }

    window.addEventListener('beforeinstallprompt', (e) => {
        e.preventDefault();
        deferredInstallPrompt = e;
        const btn = document.getElementById('btnInstallPwa');
        if (btn) btn.style.display = 'inline-flex';
    });

    document.addEventListener('visibilitychange', () => {
        if (document.hidden && liveActive) stopLiveScanner();
    });

    document.addEventListener('DOMContentLoaded', () => {
        if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
            navigator.serviceWorker.register('./sw.js').catch(() => {});
        }
        bootstrap();
        // Nạp sẵn OCR worker ngầm để bấm Camera là quét tức thì (0ms chờ khởi tạo)
        setTimeout(() => { ensureLiveOcrWorker(true); }, 1200);
    });

    return {
        switchTab, refreshData, setTicketFilter, renderTicketList,
        startLiveScanner, stopLiveScanner, toggleTorch, switchCamera, captureLiveNow,
        onImageSelected, reMatchScannedTicket, lookupManualDoc, resetScan, toggleFullPreview,
        openTicketDetail, closeTicketDetail, filterDetailItems, onColOChange, onManualQtyChange,
        openAllocSheet, stepAlloc, fillRemainingAlloc, recalcAllocSheet, confirmAllocSheet, closeAllocSheet,
        requestSaveProgress, closePinModal, verifyPinAndSave,
        saveGeminiKey, clearGeminiKey, saveApiUrl, triggerInstallPwa
    };
})();
