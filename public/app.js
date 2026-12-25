/**
 * Result Portal — browser application.
 *
 * This file deliberately contains no mappings, student IDs, or upstream URL.
 * It asks the same-origin API for PDF bytes, renders them on local canvases,
 * and prints only those canvases.
 */

const ROLL_PATTERN = /^([A-Za-z]?)(\d{4})(\d+)$/;
const PDFJS_MODULE = new URL('./vendor/pdfjs/pdf.min.mjs', import.meta.url).href;
const PDFJS_WORKER = new URL('./vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;
const PDFJS_FONTS = new URL('./vendor/pdfjs/standard_fonts/', import.meta.url).href;

const els = {
  searchView: document.getElementById('searchView'),
  resultForm: document.getElementById('resultForm'),
  input: document.getElementById('roll'),
  checkBtn: document.getElementById('checkBtn'),
  checkLabel: document.getElementById('checkLabel'),
  checkSpinner: document.getElementById('checkSpinner'),
  error: document.getElementById('error'),
  availabilityList: document.getElementById('availabilityList'),
  availabilityCount: document.getElementById('availabilityCount'),
  availabilityError: document.getElementById('availabilityError'),

  viewerView: document.getElementById('viewerView'),
  viewerStatus: document.getElementById('viewerStatus'),
  newSearchBtn: document.getElementById('newSearchBtn'),
  printBtn: document.getElementById('printBtn'),
  viewerLoading: document.getElementById('viewerLoading'),
  viewerError: document.getElementById('viewerError'),
  errorBackBtn: document.getElementById('errorBackBtn'),
  pages: document.getElementById('pages'),
};

const state = {
  generation: 0,
  searchLoading: false,
  abortController: null,
  loadingTask: null,
  pdfDocument: null,
  renderTasks: new Set(),
};

let pdfjsPromise = null;

/* ---------------------------------------------------------------------- */
/* Supported batches & programs (public labels only; no mappings)          */
/* ---------------------------------------------------------------------- */

function renderAvailability(batches) {
  const validBatches = batches.filter((batch) => (
    batch
    && typeof batch.year === 'string'
    && Array.isArray(batch.programs)
  ));
  if (!validBatches.length) throw new Error('Availability list is empty');

  const fragment = document.createDocumentFragment();
  let programCount = 0;

  for (const batch of validBatches) {
    const row = document.createElement('li');
    row.className = 'batch-row';

    const year = document.createElement('span');
    year.className = 'batch-year';
    year.textContent = batch.year;

    const programs = document.createElement('div');
    programs.className = 'program-list';

    for (const program of batch.programs) {
      if (!program || typeof program.code !== 'string' || typeof program.name !== 'string') continue;
      const chip = document.createElement('span');
      chip.className = 'program-chip';

      const code = document.createElement('span');
      code.className = 'program-code';
      code.textContent = program.code;

      const name = document.createElement('span');
      name.className = 'program-name';
      name.textContent = program.name;

      chip.append(code, name);
      programs.append(chip);
      programCount += 1;
    }

    row.append(year, programs);
    fragment.append(row);
  }

  els.availabilityList.replaceChildren(fragment);
  els.availabilityList.setAttribute('aria-busy', 'false');
  els.availabilityCount.textContent = `${validBatches.length} batches · ${programCount} options`;
}

async function loadAvailability() {
  try {
    const response = await fetch('/api/availability', {
      headers: { 'Accept': 'application/json' },
      cache: 'no-store',
      credentials: 'same-origin',
    });
    if (!response.ok) throw new Error('Availability request failed');

    const payload = await response.json();
    if (!payload || !Array.isArray(payload.batches)) throw new Error('Unexpected availability response');
    renderAvailability(payload.batches);
  } catch {
    els.availabilityList.hidden = true;
    els.availabilityCount.hidden = true;
    els.availabilityError.hidden = false;
  }
}

/* ---------------------------------------------------------------------- */
/* Search                                                                  */
/* ---------------------------------------------------------------------- */

function showError(message) {
  els.error.textContent = message;
  els.error.hidden = false;
  els.input.setAttribute('aria-invalid', 'true');
}

function clearError() {
  els.error.textContent = '';
  els.error.hidden = true;
  els.input.removeAttribute('aria-invalid');
}

function setSearchLoading(isLoading) {
  state.searchLoading = isLoading;
  els.checkBtn.disabled = isLoading;
  els.resultForm.setAttribute('aria-busy', String(isLoading));
  els.input.readOnly = isLoading;
  els.checkSpinner.hidden = !isLoading;
  els.checkLabel.textContent = isLoading ? 'Checking…' : '🔍 Check';
}

async function responseErrorMessage(response) {
  const fallback = 'Your transcript is temporarily unavailable. Please try again in a moment.';
  try {
    const payload = await response.json();
    if (payload && payload.error && typeof payload.error.message === 'string') {
      return payload.error.message;
    }
  } catch {
    // Non-JSON errors get the generic message below.
  }
  return fallback;
}

async function loadTranscript(normalizedRoll, generation) {
  if (state.abortController) state.abortController.abort();
  const controller = new AbortController();
  state.abortController = controller;

  setSearchLoading(true);
  clearError();

  try {
    const response = await fetch('/api/transcript', {
      method: 'POST',
      headers: {
        'Accept': 'application/pdf',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ roll: normalizedRoll }),
      cache: 'no-store',
      credentials: 'same-origin',
      signal: controller.signal,
    });

    if (generation !== state.generation) return;

    if (!response.ok) {
      const message = await responseErrorMessage(response);
      if (generation !== state.generation) return;
      showError(message);
      return;
    }

    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    if (!contentType.includes('application/pdf')) {
      throw new Error('Unexpected response type');
    }

    const buffer = await response.arrayBuffer();
    if (generation !== state.generation) return;
    await enterViewer(buffer, generation);
  } catch (error) {
    if (error && error.name === 'AbortError') return;
    if (generation !== state.generation) return;
    showError('We couldn’t load your transcript. Check your connection and try again.');
  } finally {
    if (state.abortController === controller) state.abortController = null;
    if (generation === state.generation) setSearchLoading(false);
  }
}

function handleSubmit(event) {
  event.preventDefault();
  if (state.searchLoading) return;

  clearError();
  const compact = els.input.value.replace(/\s+/g, '');
  if (!compact) {
    showError('Please enter a roll number.');
    els.input.focus();
    return;
  }

  const normalized = compact.replace(/^[a-z]/, (letter) => letter.toUpperCase());
  if (!ROLL_PATTERN.test(normalized)) {
    showError('Invalid format. Use e.g. 2025XXX');
    els.input.focus();
    return;
  }

  const generation = state.generation + 1;
  state.generation = generation;
  void loadTranscript(normalized, generation);
}

/* ---------------------------------------------------------------------- */
/* Inline viewer                                                           */
/* ---------------------------------------------------------------------- */

function getPdfJs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import(PDFJS_MODULE)
      .then((pdfjs) => {
        pdfjs.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
        return pdfjs;
      })
      .catch((error) => {
        pdfjsPromise = null;
        throw error;
      });
  }
  return pdfjsPromise;
}

function cancelCurrentDocument() {
  for (const task of state.renderTasks) {
    try {
      task.cancel();
    } catch {
      // The render task may already have finished.
    }
  }
  state.renderTasks.clear();

  if (state.loadingTask) {
    try {
      Promise.resolve(state.loadingTask.destroy()).catch(() => {});
    } catch {
      // Ignore teardown errors while leaving the viewer.
    }
    state.loadingTask = null;
  }

  if (state.pdfDocument) {
    try {
      Promise.resolve(state.pdfDocument.destroy()).catch(() => {});
    } catch {
      // Ignore teardown errors while leaving the viewer.
    }
    state.pdfDocument = null;
  }
}

function showViewerFailure(generation) {
  if (generation !== state.generation) return;
  els.viewerLoading.hidden = true;
  els.pages.replaceChildren();
  els.viewerError.hidden = false;
  els.printBtn.disabled = true;
  els.viewerView.dataset.state = 'error';
  els.viewerStatus.textContent = 'Unable to display transcript';
  cancelCurrentDocument();
}

async function enterViewer(buffer, generation) {
  els.searchView.hidden = true;
  els.viewerView.hidden = false;
  els.viewerView.dataset.state = 'loading';
  els.viewerStatus.textContent = 'Preparing your transcript…';
  els.viewerError.hidden = true;
  els.viewerLoading.hidden = false;
  els.pages.replaceChildren();
  els.printBtn.disabled = true;
  document.title = 'Transcript · Result Portal';
  window.scrollTo(0, 0);

  try {
    const pdfjs = await getPdfJs();
    if (generation !== state.generation) return;

    const loadingTask = pdfjs.getDocument({
      data: new Uint8Array(buffer),
      standardFontDataUrl: PDFJS_FONTS,
      isEvalSupported: false,
      useSystemFonts: true,
    });
    state.loadingTask = loadingTask;

    const pdf = await loadingTask.promise;
    if (generation !== state.generation) {
      cancelCurrentDocument();
      return;
    }
    state.loadingTask = null;
    state.pdfDocument = pdf;

    const total = pdf.numPages;
    if (!total) throw new Error('Document has no pages');

    for (let number = 1; number <= total; number += 1) {
      if (generation !== state.generation) return;
      els.viewerStatus.textContent = `Rendering page ${number} of ${total}…`;

      const page = await pdf.getPage(number);
      if (generation !== state.generation) return;

      const baseViewport = page.getViewport({ scale: 1 });
      // Render at ~2x the PDF's native points for crisp text on screens and in print.
      const targetPixelWidth = Math.min(1700, Math.max(1100, Math.round(baseViewport.width * 2)));
      const viewport = page.getViewport({ scale: targetPixelWidth / baseViewport.width });

      const wrapper = document.createElement('div');
      wrapper.className = 'page';

      const canvas = document.createElement('canvas');
      canvas.className = 'page-canvas';
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      canvas.setAttribute('role', 'img');
      canvas.setAttribute('aria-label', `Transcript page ${number} of ${total}`);
      wrapper.append(canvas);

      const context = canvas.getContext('2d', { alpha: false });
      if (!context) throw new Error('Canvas is unavailable');

      const renderTask = page.render({
        canvasContext: context,
        viewport,
        background: '#ffffff',
      });
      state.renderTasks.add(renderTask);
      try {
        await renderTask.promise;
      } finally {
        state.renderTasks.delete(renderTask);
      }
      if (generation !== state.generation) return;

      els.pages.append(wrapper);
      if (typeof page.cleanup === 'function') page.cleanup();
    }

    if (generation !== state.generation) return;
    els.viewerLoading.hidden = true;
    els.viewerView.dataset.state = 'ready';
    els.viewerStatus.textContent = `Ready · ${total} ${total === 1 ? 'page' : 'pages'}`;
    els.printBtn.disabled = false;
  } catch {
    showViewerFailure(generation);
  }
}

function startNewSearch() {
  state.generation += 1;
  if (state.abortController) {
    state.abortController.abort();
    state.abortController = null;
  }
  cancelCurrentDocument();

  els.pages.replaceChildren();
  els.viewerView.hidden = true;
  els.viewerView.removeAttribute('data-state');
  els.viewerError.hidden = true;
  els.viewerLoading.hidden = false;
  els.printBtn.disabled = true;

  els.searchView.hidden = false;
  setSearchLoading(false);
  clearError();
  document.title = 'Result Portal';
  window.scrollTo(0, 0);

  requestAnimationFrame(() => {
    els.input.focus({ preventScroll: true });
    els.input.select();
  });
}

/* ---------------------------------------------------------------------- */
/* Events                                                                  */
/* ---------------------------------------------------------------------- */

els.resultForm.addEventListener('submit', handleSubmit);

els.input.addEventListener('input', () => {
  if (!els.error.hidden && !state.searchLoading) clearError();
});

els.newSearchBtn.addEventListener('click', startNewSearch);
els.errorBackBtn.addEventListener('click', startNewSearch);
els.printBtn.addEventListener('click', () => {
  if (!els.printBtn.disabled) window.print();
});

void loadAvailability();
