// ============================================================
// TIỆN ÍCH CHUẨN HÓA & LOGIC TIẾN ĐỘ CẤP THÉP (ĐỒNG BỘ 100% VỚI WEB CHÍNH)
// ============================================================
function fmt(val) {
    const n = parseFloat(val);
    if (isNaN(n)) return '0';
    return Number(n.toFixed(3)).toLocaleString('en-US');
}

function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function escapeJsStr(str) {
    return String(str || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/"/g, '&quot;');
}

function roundQty(val, decimals = 3) {
    const f = Math.pow(10, decimals);
    return Math.round((parseFloat(val) || 0) * f) / f;
}

function normalizeProjectName(name) {
    if (!name) return '';
    let n = name.toString().normalize('NFC').replace(/\s+/g, ' ').trim().toUpperCase();
    if (/\b(DG|VT|NS)\s+/.test(n)) {
        n = n.replace(/^.*?\b(DG|VT|NS)\s+/, 'DA ');
    } else if (/^(TN|XK)\s+/.test(n)) {
        n = 'DA ' + n;
    }
    return n;
}

// Tính toán chuẩn thống nhất cho 1 dòng Tiến Độ (giống hệt web chính)
function getProgressItemMetrics(item) {
    const manualPcs = (item.manualQty !== null && item.manualQty !== undefined && item.manualQty > 0) ? parseFloat(item.manualQty) : null;
    const isAltUnitKG = (item.altUnit || '').toUpperCase().trim() === 'KG';
    const hasConversion = (item.hsqd > 0) && !isAltUnitKG;
    const baseKg = hasConversion ? (item.qty * item.hsqd) : (item.qtyKG > 0 ? item.qtyKG : item.qty);
    const basePcs = hasConversion ? item.qty : 0;
    const reqPcs = manualPcs !== null ? manualPcs : basePcs;
    const maxInputQty = reqPcs > 0 ? reqPcs : baseKg;
    const inputUnit = reqPcs > 0 ? (isAltUnitKG ? 'Tấm' : (item.altUnit || 'Tấm')) : 'KG';
    const progQty = parseFloat(item.progQty) || 0;
    const overQty = (progQty > maxInputQty && maxInputQty > 0) ? roundQty(progQty - maxInputQty, 3) : 0;
    const isOver = overQty > 0;
    const isMissing = (progQty < maxInputQty && maxInputQty > 0);
    return { manualPcs, isAltUnitKG, hasConversion, baseKg, basePcs, reqPcs, maxInputQty, inputUnit, progQty, overQty, isOver, isMissing };
}

function normalizeAllProjects() {
    (rawProgressData || []).forEach(r => { r.project = normalizeProjectName(r.project); });
    (rawActualInvData || []).forEach(r => { r.project = normalizeProjectName(r.project); });
}
