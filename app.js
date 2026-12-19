(function () {
  'use strict';

  var PAGE_WIDTH_MM = 210;
  var PAGE_HEIGHT_MM = 297;
  var LANDSCAPE_WIDTH_MM = 297;
  var LANDSCAPE_HEIGHT_MM = 210;
  var PAGE_GAP_MM = 4;
  var SETTINGS_KEY = 'image-batch-print.settings.v1';
  var collator = new Intl.Collator('th', { numeric: true, sensitivity: 'base' });

  var layouts = {
    1: { cols: 1, rows: 1 },
    2: { cols: 1, rows: 2 },
    4: { cols: 2, rows: 2 },
    6: { cols: 2, rows: 3 },
    9: { cols: 3, rows: 3 },
    12: { cols: 3, rows: 4 }
  };

  var els = {
    fileInput: document.getElementById('fileInput'),
    dropzone: document.getElementById('dropzone'),
    fileList: document.getElementById('fileList'),
    emptyFiles: document.getElementById('emptyFiles'),
    fileStat: document.getElementById('fileStat'),
    fileCountBadge: document.getElementById('fileCountBadge'),
    pageCountBadge: document.getElementById('pageCountBadge'),
    clearAllBtn: document.getElementById('clearAllBtn'),
    sortBtn: document.getElementById('sortBtn'),
    layoutSelect: document.getElementById('layoutSelect'),
    orientationSelect: document.getElementById('orientationSelect'),
    fitSelect: document.getElementById('fitSelect'),
    marginSelect: document.getElementById('marginSelect'),
    showNameInput: document.getElementById('showNameInput'),
    cutLineInput: document.getElementById('cutLineInput'),
    pageNumberInput: document.getElementById('pageNumberInput'),
    previewStage: document.getElementById('previewStage'),
    emptyPreview: document.getElementById('emptyPreview'),
    previewHint: document.getElementById('previewHint'),
    printBtn: document.getElementById('printBtn'),
    printLabel: document.getElementById('printLabel'),
    directPrintBtn: document.getElementById('directPrintBtn'),
    directPrintLabel: document.getElementById('directPrintLabel'),
    printerField: document.getElementById('printerField'),
    printerSelect: document.getElementById('printerSelect'),
    printerStatus: document.getElementById('printerStatus'),
    footerTip: document.getElementById('footerTip'),
    printStyle: document.getElementById('printStyle'),
    toast: document.getElementById('toast')
  };

  var state = {
    items: [],
    nextId: 1,
    layout: 4,
    orientation: 'auto',
    fit: 'contain',
    margin: 10,
    showName: false,
    cutLine: false,
    pageNumber: true,
    printer: '',
    dragId: null
  };

  var APP_ID = 'image-batch-print';
  var toastTimer = null;
  var printBusy = false;
  var busyMode = null;
  var serverMode = false;
  var serverInfo = null;

  function saveSettings() {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify({
        version: 2,
        layout: state.layout,
        orientation: state.orientation,
        fit: state.fit,
        margin: state.margin,
        showName: state.showName,
        cutLine: state.cutLine,
        pageNumber: state.pageNumber,
        printer: state.printer || ''
      }));
    } catch (error) {
      /* Local storage can be unavailable for local files. Settings are optional. */
    }
  }

  function loadSettings() {
    try {
      var raw = localStorage.getItem(SETTINGS_KEY);
      if (!raw) return;
      var saved = JSON.parse(raw);
      if (layouts[saved.layout]) state.layout = Number(saved.layout);
      // Older saves had a single orientation for the whole job. Move them to auto
      // once, so landscape photos stop landing on portrait paper.
      if (saved.orientation === 'auto' || saved.orientation === 'portrait' || saved.orientation === 'landscape') {
        state.orientation = Number(saved.version) >= 2 ? saved.orientation : 'auto';
      }
      if (saved.fit === 'contain' || saved.fit === 'cover') state.fit = saved.fit;
      if ([6, 10, 15].indexOf(Number(saved.margin)) >= 0) state.margin = Number(saved.margin);
      state.showName = !!saved.showName;
      state.cutLine = !!saved.cutLine;
      state.pageNumber = saved.pageNumber !== false;
      if (typeof saved.printer === 'string') state.printer = saved.printer.slice(0, 200);
    } catch (error) {
      /* Ignore malformed or unavailable settings. */
    }
  }

  function syncControls() {
    els.layoutSelect.value = String(state.layout);
    els.orientationSelect.value = state.orientation;
    els.fitSelect.value = state.fit;
    els.marginSelect.value = String(state.margin);
    els.showNameInput.checked = state.showName;
    els.cutLineInput.checked = state.cutLine;
    els.pageNumberInput.checked = state.pageNumber;
  }

  function showToast(message) {
    if (!message) return;
    window.clearTimeout(toastTimer);
    els.toast.textContent = message;
    els.toast.hidden = false;
    toastTimer = window.setTimeout(function () {
      els.toast.hidden = true;
    }, 3600);
  }

  var autoRefreshTimer = null;

  function scheduleAutoRefresh() {
    if (state.orientation !== 'auto') return;
    window.clearTimeout(autoRefreshTimer);
    autoRefreshTimer = window.setTimeout(function () {
      renderPreview();
      updateSummary();
      updatePrintStyle();
    }, 120);
  }

  function formatSize(bytes) {
    if (!bytes && bytes !== 0) return '';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  }

  function isSupportedImage(file) {
    var type = (file.type || '').toLowerCase();
    if (type === 'image/heic' || type === 'image/heif') return false;
    if (/^image\/(jpeg|png|webp|gif|bmp|svg\+xml|avif)$/.test(type)) return true;
    return /\.(jpe?g|png|webp|gif|bmp|svg|avif)$/i.test(file.name || '');
  }

  function chunk(list, size) {
    var pages = [];
    for (var i = 0; i < list.length; i += size) pages.push(list.slice(i, i + size));
    return pages;
  }

  function pageCount() {
    return state.items.length ? Math.ceil(state.items.length / state.layout) : 0;
  }

  function gridFor(layout, orientation) {
    var base = layouts[layout] || layouts[4];
    var cols = base.cols;
    var rows = base.rows;
    if (orientation === 'landscape' && cols < rows) {
      var swap = cols;
      cols = rows;
      rows = swap;
    }
    return { cols: cols, rows: rows };
  }

  function pageOrientation(pageItems) {
    if (state.orientation !== 'auto') return state.orientation;
    var landscape = 0;
    var portrait = 0;
    pageItems.forEach(function (item) {
      if (!item.width || !item.height) return;
      if (item.width > item.height) landscape += 1;
      else portrait += 1;
    });
    return landscape > portrait ? 'landscape' : 'portrait';
  }

  function orientationLabel() {
    if (state.orientation === 'auto') return 'อัตโนมัติ (ตามภาพ)';
    return state.orientation === 'landscape' ? 'แนวนอน' : 'แนวตั้ง';
  }

  function previewMarginPercent(orientation) {
    var width = orientation === 'landscape' ? LANDSCAPE_WIDTH_MM : PAGE_WIDTH_MM;
    return (state.margin / width) * 100;
  }

  function previewGapPercent(orientation) {
    var width = orientation === 'landscape' ? LANDSCAPE_WIDTH_MM : PAGE_WIDTH_MM;
    return (PAGE_GAP_MM / width) * 100;
  }

  function updatePrintStyle() {
    var auto = state.orientation === 'auto';
    var landscape = state.orientation === 'landscape';
    var width = landscape ? LANDSCAPE_WIDTH_MM : PAGE_WIDTH_MM;
    var height = landscape ? LANDSCAPE_HEIGHT_MM : PAGE_HEIGHT_MM;
    var css = [];

    if (auto) {
      // Mixed orientation: each sheet names its own page rule, so browsers that
      // support named pages print landscape sheets on landscape paper.
      css.push('@page { size: ' + PAGE_WIDTH_MM + 'mm ' + PAGE_HEIGHT_MM + 'mm; margin: 0; }');
      css.push('@page sheet-landscape { size: ' + LANDSCAPE_WIDTH_MM + 'mm ' + LANDSCAPE_HEIGHT_MM + 'mm; margin: 0; }');
      css.push('@media print {');
      css.push('  .sheet { width: ' + PAGE_WIDTH_MM + 'mm; height: ' + PAGE_HEIGHT_MM + 'mm; padding: ' + state.margin + 'mm; }');
      css.push('  .sheet.landscape { width: ' + LANDSCAPE_WIDTH_MM + 'mm; height: ' + LANDSCAPE_HEIGHT_MM + 'mm; page: sheet-landscape; }');
    } else {
      css.push('@page { size: ' + width + 'mm ' + height + 'mm; margin: 0; }');
      css.push('@media print {');
      css.push('  .sheet { width: ' + width + 'mm; height: ' + height + 'mm; padding: ' + state.margin + 'mm; }');
    }

    css.push('  .sheet-grid { gap: ' + PAGE_GAP_MM + 'mm; }');
    css.push('  .print-caption { padding-top: 2mm; font-size: 9px; }');
    css.push('  .page-no { right: 3mm; bottom: 2mm; }');
    css.push('}');

    els.printStyle.textContent = css.join('\n');
  }

  function directReady() {
    return serverMode && !!serverInfo && Array.isArray(serverInfo.printers) && serverInfo.printers.length > 0;
  }

  function updateSummary() {
    var count = state.items.length;
    var pages = pageCount();
    var totalBytes = state.items.reduce(function (sum, item) { return sum + item.size; }, 0);
    var totalText = count ? formatSize(totalBytes) : '';

    els.fileCountBadge.textContent = count + ' ภาพ';
    els.pageCountBadge.textContent = pages + ' หน้า';
    els.clearAllBtn.disabled = count === 0 || printBusy;
    els.sortBtn.disabled = count < 2 || printBusy;
    els.printBtn.disabled = printBusy || count === 0;
    els.directPrintBtn.disabled = printBusy || count === 0 || !directReady();

    if (!count) {
      els.fileStat.textContent = 'ยังไม่มีภาพ';
      els.previewHint.textContent = 'เพิ่มภาพแล้วตัวอย่างจะแสดงที่นี่';
      return;
    }

    var orientationText = orientationLabel();
    els.fileStat.textContent = count + ' ภาพ • ' + pages + ' หน้า • ' + totalText;
    els.previewHint.textContent = count + ' ภาพ • ' + pages + ' หน้า • A4 ' + orientationText + ' • ' + state.layout + ' ภาพต่อหน้า';
  }

  function metaText(item) {
    var parts = [];
    if (item.width && item.height) parts.push(item.width + ' × ' + item.height + ' px');
    parts.push(formatSize(item.size));
    if (!item.width && !item.height) parts.push('กำลังอ่านขนาด...');
    return parts.filter(Boolean).join(' • ');
  }

  function updateItemMeta(item) {
    var row = els.fileList.querySelector('.file-item[data-id="' + item.id + '"]');
    if (!row) return;
    var meta = row.querySelector('.file-meta span');
    if (meta) meta.textContent = metaText(item);
  }

  function probeImage(item) {
    var probe = new Image();
    probe.onload = function () {
      item.width = probe.naturalWidth;
      item.height = probe.naturalHeight;
      updateItemMeta(item);
      scheduleAutoRefresh();
    };
    probe.onerror = function () {
      var index = state.items.indexOf(item);
      if (index >= 0) state.items.splice(index, 1);
      URL.revokeObjectURL(item.url);
      renderAll();
      showToast('เปิดภาพ "' + item.name + '" ไม่ได้ จึงนำออกจากชุด');
    };
    probe.src = item.url;
  }

  function addFiles(fileList) {
    if (printBusy) {
      showToast('กำลังพิมพ์อยู่ กรุณารอให้เสร็จก่อนเพิ่มภาพ');
      return;
    }
    var files = Array.prototype.slice.call(fileList || []);
    if (!files.length) return;

    var added = 0;
    var skipped = 0;
    files.forEach(function (file) {
      if (!isSupportedImage(file)) {
        skipped += 1;
        return;
      }
      var item = {
        id: state.nextId,
        file: file,
        name: file.name || ('ภาพ ' + state.nextId),
        size: file.size || 0,
        url: URL.createObjectURL(file),
        width: 0,
        height: 0
      };
      state.nextId += 1;
      state.items.push(item);
      added += 1;
      probeImage(item);
    });

    if (added) renderAll();
    if (added && skipped) showToast('เพิ่ม ' + added + ' ภาพ และข้าม ' + skipped + ' ไฟล์ที่ไม่รองรับ');
    else if (added) showToast('เพิ่ม ' + added + ' ภาพแล้ว');
    else showToast('ไม่พบไฟล์ภาพที่รองรับในรายการที่เลือก');
  }

  function renderFileList() {
    els.fileList.replaceChildren();
    els.emptyFiles.hidden = state.items.length > 0;

    state.items.forEach(function (item, index) {
      var li = document.createElement('li');
      li.className = 'file-item';
      li.draggable = true;
      li.dataset.id = String(item.id);

      var number = document.createElement('span');
      number.className = 'file-index';
      number.textContent = String(index + 1).padStart(2, '0');

      var thumb = document.createElement('img');
      thumb.className = 'file-thumb';
      thumb.src = item.url;
      thumb.alt = '';
      thumb.draggable = false;

      var meta = document.createElement('div');
      meta.className = 'file-meta';
      var name = document.createElement('strong');
      name.textContent = item.name;
      name.title = item.name;
      var info = document.createElement('span');
      info.textContent = metaText(item);
      meta.append(name, info);

      var actions = document.createElement('div');
      actions.className = 'file-actions';

      var up = document.createElement('button');
      up.type = 'button';
      up.className = 'icon-btn';
      up.dataset.action = 'up';
      up.setAttribute('aria-label', 'เลื่อนภาพขึ้น');
      up.title = 'เลื่อนขึ้น';
      up.textContent = '↑';
      up.disabled = index === 0;

      var down = document.createElement('button');
      down.type = 'button';
      down.className = 'icon-btn';
      down.dataset.action = 'down';
      down.setAttribute('aria-label', 'เลื่อนภาพลง');
      down.title = 'เลื่อนลง';
      down.textContent = '↓';
      down.disabled = index === state.items.length - 1;

      var remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'icon-btn remove';
      remove.dataset.action = 'remove';
      remove.setAttribute('aria-label', 'นำภาพออกจากชุด');
      remove.title = 'นำออก';
      remove.textContent = '×';

      actions.append(up, down, remove);
      li.append(number, thumb, meta, actions);
      els.fileList.appendChild(li);
    });
  }

  function renderPreview() {
    Array.prototype.slice.call(els.previewStage.querySelectorAll('.sheet')).forEach(function (sheet) {
      sheet.remove();
    });

    var pages = chunk(state.items, state.layout);
    els.emptyPreview.hidden = pages.length > 0;

    pages.forEach(function (pageItems, pageIndex) {
      var pageOrientationValue = pageOrientation(pageItems);
      var isLandscape = pageOrientationValue === 'landscape';
      var grid = gridFor(state.layout, pageOrientationValue);

      var sheet = document.createElement('section');
      sheet.className = 'sheet' + (isLandscape ? ' landscape' : '');
      sheet.style.setProperty('--preview-margin', previewMarginPercent(pageOrientationValue).toFixed(2) + '%');
      sheet.style.setProperty('--preview-gap', previewGapPercent(pageOrientationValue).toFixed(2) + '%');
      sheet.setAttribute('aria-label', 'ตัวอย่างหน้า ' + (pageIndex + 1) + ' จาก ' + pages.length + ' (' + (isLandscape ? 'แนวนอน' : 'แนวตั้ง') + ')');

      var sheetGrid = document.createElement('div');
      sheetGrid.className = 'sheet-grid';
      sheetGrid.style.gridTemplateColumns = 'repeat(' + grid.cols + ', minmax(0, 1fr))';
      sheetGrid.style.gridTemplateRows = 'repeat(' + grid.rows + ', minmax(0, 1fr))';

      pageItems.forEach(function (item) {
        var cell = document.createElement('div');
        cell.className = 'print-cell fit-' + state.fit + (state.cutLine ? ' has-cutline' : '');

        var imageWrap = document.createElement('div');
        imageWrap.className = 'image-wrap';

        var img = document.createElement('img');
        img.src = item.url;
        img.alt = item.name;
        img.draggable = false;
        imageWrap.appendChild(img);
        cell.appendChild(imageWrap);

        if (state.showName) {
          var caption = document.createElement('div');
          caption.className = 'print-caption';
          caption.textContent = item.name;
          caption.title = item.name;
          cell.appendChild(caption);
        }

        sheetGrid.appendChild(cell);
      });

      sheet.appendChild(sheetGrid);

      if (state.pageNumber) {
        var pageNo = document.createElement('div');
        pageNo.className = 'page-no';
        pageNo.textContent = (pageIndex + 1) + ' / ' + pages.length;
        sheet.appendChild(pageNo);
      }

      els.previewStage.appendChild(sheet);
    });
  }

  function renderAll() {
    renderFileList();
    renderPreview();
    updateSummary();
    updatePrintStyle();
  }

  function removeItem(id) {
    if (printBusy) {
      showToast('กำลังพิมพ์อยู่ กรุณารอให้เสร็จก่อนแก้ไขรายการ');
      return;
    }
    var index = state.items.findIndex(function (item) { return item.id === id; });
    if (index < 0) return;
    var item = state.items[index];
    state.items.splice(index, 1);
    URL.revokeObjectURL(item.url);
    renderAll();
  }

  function moveItem(id, direction) {
    if (printBusy) {
      showToast('กำลังพิมพ์อยู่ กรุณารอให้เสร็จก่อนแก้ไขรายการ');
      return;
    }
    var index = state.items.findIndex(function (item) { return item.id === id; });
    var target = index + direction;
    if (index < 0 || target < 0 || target >= state.items.length) return;
    var moved = state.items.splice(index, 1)[0];
    state.items.splice(target, 0, moved);
    renderAll();
  }

  function clearAll() {
    if (printBusy) {
      showToast('กำลังพิมพ์อยู่ กรุณารอให้เสร็จก่อนล้างรายการ');
      return;
    }
    if (!state.items.length) return;
    if (!window.confirm('นำภาพทั้งหมดออกจากชุดพิมพ์หรือไม่')) return;
    state.items.forEach(function (item) { URL.revokeObjectURL(item.url); });
    state.items = [];
    renderAll();
    showToast('ล้างภาพทั้งหมดแล้ว');
  }

  function sortByName() {
    if (printBusy) {
      showToast('กำลังพิมพ์อยู่ กรุณารอให้เสร็จก่อนเรียงลำดับใหม่');
      return;
    }
    state.items.sort(function (a, b) { return collator.compare(a.name, b.name); });
    renderAll();
  }

  function handleDrop(event) {
    event.preventDefault();
    els.dropzone.classList.remove('is-dragover');
    if (event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files.length) {
      addFiles(event.dataTransfer.files);
    }
  }

  function bindDropzone() {
    els.dropzone.addEventListener('click', function (event) {
      if (event.target.closest('label, button')) return;
      els.fileInput.click();
    });

    els.dropzone.addEventListener('keydown', function (event) {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        els.fileInput.click();
      }
    });

    ['dragenter', 'dragover'].forEach(function (type) {
      els.dropzone.addEventListener(type, function (event) {
        event.preventDefault();
        event.stopPropagation();
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
        els.dropzone.classList.add('is-dragover');
      });
    });

    ['dragleave', 'dragend'].forEach(function (type) {
      els.dropzone.addEventListener(type, function (event) {
        event.preventDefault();
        if (!els.dropzone.contains(event.relatedTarget)) els.dropzone.classList.remove('is-dragover');
      });
    });

    els.dropzone.addEventListener('drop', function (event) {
      event.stopPropagation();
      handleDrop(event);
    });

    els.fileInput.addEventListener('change', function () {
      addFiles(els.fileInput.files);
      els.fileInput.value = '';
    });
  }

  function bindGlobalDrop() {
    window.addEventListener('dragover', function (event) {
      if (!event.dataTransfer) return;
      var types = Array.prototype.slice.call(event.dataTransfer.types || []);
      if (types.indexOf('Files') >= 0) event.preventDefault();
    });

    window.addEventListener('drop', function (event) {
      if (event.target.closest('#dropzone, #fileList')) return;
      if (!event.dataTransfer || !event.dataTransfer.files || !event.dataTransfer.files.length) return;
      event.preventDefault();
      addFiles(event.dataTransfer.files);
    });
  }

  function bindFileList() {
    els.fileList.addEventListener('click', function (event) {
      var button = event.target.closest('button[data-action]');
      if (!button) return;
      var row = button.closest('.file-item');
      if (!row) return;
      var id = Number(row.dataset.id);
      if (button.dataset.action === 'remove') removeItem(id);
      else if (button.dataset.action === 'up') moveItem(id, -1);
      else if (button.dataset.action === 'down') moveItem(id, 1);
    });

    els.fileList.addEventListener('dragstart', function (event) {
      var row = event.target.closest('.file-item');
      if (!row) return;
      state.dragId = Number(row.dataset.id);
      row.classList.add('is-dragging');
      if (event.dataTransfer) {
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', row.dataset.id);
      }
    });

    els.fileList.addEventListener('dragover', function (event) {
      var row = event.target.closest('.file-item');
      if (!row || state.dragId === null) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
      Array.prototype.slice.call(els.fileList.querySelectorAll('.is-drop-target')).forEach(function (item) {
        if (item !== row) item.classList.remove('is-drop-target');
      });
      row.classList.add('is-drop-target');
    });

    els.fileList.addEventListener('dragleave', function (event) {
      var row = event.target.closest('.file-item');
      if (row && !row.contains(event.relatedTarget)) row.classList.remove('is-drop-target');
    });

    els.fileList.addEventListener('drop', function (event) {
      event.preventDefault();
      event.stopPropagation();
      var row = event.target.closest('.file-item');
      if (!row || state.dragId === null) return;
      var targetId = Number(row.dataset.id);
      var fromIndex = state.items.findIndex(function (item) { return item.id === state.dragId; });
      if (fromIndex < 0) return;
      var moved = state.items.splice(fromIndex, 1)[0];
      var targetIndex = state.items.findIndex(function (item) { return item.id === targetId; });
      if (targetIndex < 0) targetIndex = state.items.length;
      state.items.splice(targetIndex, 0, moved);
      state.dragId = null;
      renderAll();
    });

    els.fileList.addEventListener('dragend', function () {
      state.dragId = null;
      Array.prototype.slice.call(els.fileList.querySelectorAll('.is-dragging, .is-drop-target')).forEach(function (item) {
        item.classList.remove('is-dragging', 'is-drop-target');
      });
    });
  }

  function bindControls() {
    els.layoutSelect.addEventListener('change', function () {
      state.layout = Number(els.layoutSelect.value);
      saveSettings();
      renderAll();
    });

    els.orientationSelect.addEventListener('change', function () {
      state.orientation = els.orientationSelect.value;
      saveSettings();
      renderAll();
    });

    els.fitSelect.addEventListener('change', function () {
      state.fit = els.fitSelect.value;
      saveSettings();
      renderAll();
    });

    els.marginSelect.addEventListener('change', function () {
      state.margin = Number(els.marginSelect.value);
      saveSettings();
      renderAll();
    });

    els.showNameInput.addEventListener('change', function () {
      state.showName = els.showNameInput.checked;
      saveSettings();
      renderAll();
    });

    els.cutLineInput.addEventListener('change', function () {
      state.cutLine = els.cutLineInput.checked;
      saveSettings();
      renderAll();
    });

    els.pageNumberInput.addEventListener('change', function () {
      state.pageNumber = els.pageNumberInput.checked;
      saveSettings();
      renderAll();
    });

    els.clearAllBtn.addEventListener('click', clearAll);
    els.sortBtn.addEventListener('click', sortByName);

    els.printerSelect.addEventListener('change', function () {
      state.printer = els.printerSelect.value;
      saveSettings();
      updatePrinterStatus();
    });
  }

  function friendlyError(error) {
    if (error && error.message) {
      if (/Failed to fetch|NetworkError|Load failed/i.test(error.message)) {
        return 'เชื่อมต่อเซิร์ฟเวอร์ในเครื่องไม่ได้ กรุณาเปิดโปรแกรมผ่าน start.cmd อีกครั้ง';
      }
      return error.message;
    }
    return 'ส่งงานพิมพ์ไม่สำเร็จ';
  }

  function apiRequest(method, apiPath, body, contentType) {
    var options = { method: method, cache: 'no-store', headers: {} };
    if (body !== undefined && body !== null) {
      if (body instanceof Blob) {
        options.body = body;
        options.headers['Content-Type'] = contentType || 'application/octet-stream';
      } else {
        options.body = JSON.stringify(body);
        options.headers['Content-Type'] = 'application/json';
      }
    }
    return fetch(apiPath, options).then(function (response) {
      return response.text().then(function (text) {
        var data = null;
        try { data = text ? JSON.parse(text) : {}; } catch (error) { data = null; }
        if (!response.ok || !data || data.ok === false) {
          var message = data && data.error ? data.error : ('เซิร์ฟเวอร์ในเครื่องตอบกลับผิดพลาด (HTTP ' + response.status + ')');
          var failure = new Error(message);
          failure.status = response.status;
          throw failure;
        }
        return data;
      });
    });
  }

  function loadImageElement(src) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      img.onload = function () { resolve(img); };
      img.onerror = function () { reject(new Error('เปิดภาพเพื่อเตรียมส่งพิมพ์ไม่สำเร็จ')); };
      img.src = src;
    });
  }

  function prepareUploadBlob(item) {
    var type = (item.file.type || '').toLowerCase();
    if (type === 'image/jpeg' || type === 'image/jpg' || type === 'image/png' || type === 'image/gif' || type === 'image/bmp') {
      return Promise.resolve(item.file);
    }
    // WebP / AVIF / SVG and files without a known type are drawn to PNG in the
    // browser, because the Windows print engine reads PNG but not WebP or SVG.
    return loadImageElement(item.url).then(function (img) {
      var width = img.naturalWidth || img.width;
      var height = img.naturalHeight || img.height;
      if (!width || !height) throw new Error('อ่านขนาดภาพ "' + item.name + '" ไม่ได้');
      var maxSide = 6000;
      var ratio = Math.min(1, maxSide / Math.max(width, height));
      var canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(width * ratio));
      canvas.height = Math.max(1, Math.round(height * ratio));
      var ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('เบราว์เซอร์นี้แปลงไฟล์ภาพเพื่อพิมพ์ไม่ได้');
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      return new Promise(function (resolve, reject) {
        canvas.toBlob(function (blob) {
          if (blob) resolve(blob);
          else reject(new Error('แปลงภาพ "' + item.name + '" เป็น PNG ไม่สำเร็จ'));
        }, 'image/png');
      });
    });
  }

  function applyServerInfo(info) {
    if (!info || info.app !== APP_ID) return;
    serverInfo = info;
    serverMode = true;

    var printers = Array.isArray(info.printers) ? info.printers.slice() : [];
    printers.sort(function (a, b) {
      if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
      if (a.offline !== b.offline) return a.offline ? 1 : -1;
      return 0;
    });
    serverInfo.printers = printers;

    els.printerSelect.replaceChildren();
    printers.forEach(function (printer) {
      var option = document.createElement('option');
      option.value = printer.name;
      option.textContent = printer.name + (printer.isDefault ? ' (ค่าเริ่มต้น)' : '') + (printer.offline ? ' (ออฟไลน์)' : '');
      els.printerSelect.appendChild(option);
    });

    var names = printers.map(function (printer) { return printer.name; });
    var chosen = '';
    if (state.printer && names.indexOf(state.printer) >= 0) chosen = state.printer;
    else if (info.defaultPrinter && names.indexOf(info.defaultPrinter) >= 0) chosen = info.defaultPrinter;
    else if (names.length) chosen = names[0];
    state.printer = chosen;
    if (chosen) els.printerSelect.value = chosen;

    var hasPrinters = printers.length > 0;
    els.printerField.hidden = !hasPrinters;
    els.directPrintBtn.hidden = !hasPrinters;
    if (hasPrinters) {
      els.directPrintBtn.classList.add('btn-primary');
      els.printBtn.classList.remove('btn-primary');
      els.printBtn.classList.add('btn-secondary');
    }

    updatePrinterStatus();
    updateSummary();
    applyBusyLabels();
  }

  function updatePrinterStatus() {
    if (!serverMode) {
      els.printerStatus.hidden = true;
      return;
    }
    els.printerStatus.hidden = false;
    els.printerStatus.classList.remove('is-empty');
    if (!serverInfo.printers.length) {
      els.printerStatus.classList.add('is-empty');
      els.printerStatus.textContent = 'ไม่พบเครื่องพิมพ์ในเครื่องนี้ ใช้ปุ่มพิมพ์ผ่านเบราว์เซอร์หรือบันทึกเป็น PDF แทนได้';
      els.footerTip.textContent = 'เคล็ดลับ: พิมพ์ผ่านหน้าต่างเบราว์เซอร์แล้วปิด Headers and footers เพื่อขอบกระดาษที่สะอาด';
      return;
    }
    var selected = state.printer || serverInfo.defaultPrinter;
    var found = serverInfo.printers.find(function (printer) { return printer.name === selected; });
    els.printerStatus.textContent = 'พิมพ์ตรงไปยัง: ' + (found ? found.name : selected) +
      (found && found.isDefault ? ' (เครื่องพิมพ์เริ่มต้น)' : '') +
      (found && found.offline ? ' • ขณะนี้ออฟไลน์' : '');
    els.footerTip.textContent = 'โหมดพิมพ์ตรง: ภาพถูกส่งไปยังเครื่องพิมพ์ในเครื่องนี้เท่านั้น ไม่ผ่านอินเทอร์เน็ต';
  }

  function initServerMode() {
    if (location.protocol !== 'http:' && location.protocol !== 'https:') return;
    fetch('/api/info', { cache: 'no-store' }).then(function (response) {
      return response.ok ? response.json() : null;
    }).then(function (info) {
      if (info && info.app === APP_ID) applyServerInfo(info);
    }).catch(function () {
      /* Keep browser-dialog printing when the local print service is not reachable. */
    });
  }

  function directPrint() {
    if (printBusy || !state.items.length) return;
    if (!directReady()) {
      showToast('ไม่พบเครื่องพิมพ์ที่พร้อมใช้งานในเครื่องนี้');
      return;
    }
    var printer = els.printerSelect.value || state.printer || serverInfo.defaultPrinter;
    if (!printer) {
      showToast('กรุณาเลือกเครื่องพิมพ์ก่อน');
      return;
    }

    var items = state.items.slice();
    var jobId = null;
    setBusy(true, 'direct');
    els.directPrintLabel.textContent = 'กำลังเตรียมงานพิมพ์...';

    apiRequest('POST', '/api/jobs', {
      printer: printer,
      count: items.length,
      names: items.map(function (item) { return item.name; }),
      settings: {
        layout: state.layout,
        orientation: state.orientation,
        fit: state.fit,
        margin: state.margin,
        showName: state.showName,
        cutLine: state.cutLine,
        pageNumber: state.pageNumber
      }
    }).then(function (job) {
      jobId = job.jobId;
      var chain = Promise.resolve();
      items.forEach(function (item, index) {
        chain = chain.then(function () {
          els.directPrintLabel.textContent = 'กำลังส่งภาพ ' + (index + 1) + '/' + items.length + '...';
          return prepareUploadBlob(item).then(function (blob) {
            var query = '/api/jobs/' + jobId + '/images/' + index + '?name=' + encodeURIComponent(item.name);
            return apiRequest('PUT', query, blob, blob.type || 'application/octet-stream');
          });
        });
      });
      return chain.then(function () {
        els.directPrintLabel.textContent = 'กำลังส่งไปเครื่องพิมพ์...';
        return apiRequest('POST', '/api/jobs/' + jobId + '/print', { printer: printer });
      });
    }).then(function (result) {
      jobId = null;
      var pages = Number(result.pages) || 0;
      var target = result.printer || printer;
      showToast('ส่งงานพิมพ์ ' + pages + ' หน้าไปยัง "' + target + '" แล้ว');
    }).catch(function (error) {
      showToast('พิมพ์ไม่สำเร็จ: ' + friendlyError(error));
      if (jobId) apiRequest('DELETE', '/api/jobs/' + jobId).catch(function () {});
    }).then(function () {
      setBusy(false);
    });
  }

  function waitForImages() {
    var images = Array.prototype.slice.call(els.previewStage.querySelectorAll('img'));
    return Promise.all(images.map(function (img) {
      if (img.complete && img.naturalWidth > 0) return Promise.resolve();
      if (typeof img.decode === 'function') return img.decode().catch(function () { return null; });
      return new Promise(function (resolve) {
        img.addEventListener('load', resolve, { once: true });
        img.addEventListener('error', resolve, { once: true });
      });
    }));
  }

  function applyBusyLabels() {
    var browserIdle = directReady() ? 'พิมพ์ผ่านหน้าต่างเบราว์เซอร์' : 'พิมพ์ทั้งหมด';
    els.printLabel.textContent = (printBusy && busyMode === 'browser') ? 'กำลังเตรียมภาพ...' : browserIdle;
    els.directPrintLabel.textContent = (printBusy && busyMode === 'direct') ? 'กำลังพิมพ์...' : 'พิมพ์ออกเครื่องพิมพ์ทันที';
  }

  function setBusy(busy, mode) {
    printBusy = busy;
    busyMode = busy ? (mode || 'browser') : null;
    updateSummary();
    applyBusyLabels();
  }

  function bindPrint() {
    els.printBtn.addEventListener('click', function () {
      if (!state.items.length || printBusy) return;
      setBusy(true, 'browser');
      waitForImages().then(function () {
        if (busyMode !== 'browser') return;
        window.print();
        window.setTimeout(function () {
          if (busyMode === 'browser') setBusy(false);
        }, 800);
      });
    });

    els.directPrintBtn.addEventListener('click', directPrint);

    window.addEventListener('afterprint', function () {
      if (busyMode === 'browser') setBusy(false);
    });
  }

  function init() {
    loadSettings();
    syncControls();
    bindDropzone();
    bindGlobalDrop();
    bindFileList();
    bindControls();
    bindPrint();
    renderAll();
    initServerMode();
  }

  init();
}());
