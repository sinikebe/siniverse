import { GARAGE_VIEWS } from './garage-views.mjs';

export function createGarageScreen(host, api, { onSelect, onExit, onChange }) {
  // The same panel stays in the same DOM parent when the dialog is promoted
  // from a projected, non-modal screen to the browser's top layer.
  const dialog = document.createElement('dialog');
  dialog.id = 'garage-screen';
  dialog.className = 'garage-screen';
  dialog.setAttribute('aria-label', 'Écran Garapp du garage');
  dialog.innerHTML = `
    <div class="garage-projection">
      <div class="garage-panel">
        <p class="garage-loading" role="status">Ouverture de Garapp…</p>
        <button type="button" id="garage-select-garage" aria-label="Agrandir l’écran Garapp" aria-haspopup="dialog">
          <strong>Garapp</strong><span>Agrandir ↗</span>
        </button>
      </div>
    </div>
    <header class="garage-toolbar" hidden>
      <h2 id="garage-screen-title" tabindex="-1">Garapp</h2>
      <button type="button" id="garage-exit">Retour au garage</button>
    </header>`;
  host.append(dialog);

  const projection = dialog.querySelector('.garage-projection');
  const panel = dialog.querySelector('.garage-panel');
  const loading = dialog.querySelector('.garage-loading');
  const wallButton = dialog.querySelector('#garage-select-garage');
  const toolbar = dialog.querySelector('.garage-toolbar');
  const title = dialog.querySelector('#garage-screen-title');
  let surface, world, frame;
  let visible = false, expanded = false, withoutWorld = false;
  let requestedView = 'garage', pendingHash = null, enlargeFromWall = null;

  function appUrl(view) {
    const url = new URL(api.apps.garapp.url);
    url.hash = view;
    return url.href;
  }

  function loadApp(view) {
    if (frame) return;
    requestedView = view;
    frame = document.createElement('iframe');
    frame.id = 'garage-frame-garapp';
    frame.title = 'Garapp — suivi des véhicules';
    frame.sandbox = 'allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads allow-modals';
    frame.allow = 'fullscreen; clipboard-write';
    frame.referrerPolicy = 'no-referrer';
    frame.addEventListener('load', () => {
      loading.hidden = true;
      if (pendingHash) {
        frame.contentWindow.location.replace(appUrl(pendingHash));
        pendingHash = null;
      }
    }, { once: true });
    frame.src = appUrl(view);
    panel.insertBefore(frame, wallButton);
  }

  function showWall() {
    // Assigning open directly displays the non-modal screen without taking
    // keyboard focus away from someone walking through the garage.
    dialog.open = visible;
    if (withoutWorld) panel.hidden = !visible;
    surface?.setOverlay(withoutWorld);
    surface?.setEnabled(visible);
  }

  function close({ save = true, focus = true } = {}) {
    if (!expanded) return;
    dialog.close();
    expanded = false;
    document.body.classList.remove('garage-screen-open');
    dialog.classList.remove('is-expanded');
    toolbar.hidden = true;
    wallButton.hidden = false;
    showWall();
    if (visible && focus) wallButton.focus({ preventScroll: true });
    if (save) onChange();
  }

  function setVisible(next, initialView = 'garage') {
    if (visible === next) return;
    visible = next;
    if (visible) loadApp(initialView);
    else {
      enlargeFromWall = null;
      close({ save: false, focus: false });
    }
    if (!expanded) showWall();
  }

  wallButton.addEventListener('click', () => {
    // Garapp may have switched tabs internally. Enlarging the physical screen
    // must preserve its current tab, scroll position and unfinished form.
    enlargeFromWall = requestedView;
    onSelect(requestedView);
  });
  dialog.querySelector('#garage-exit').addEventListener('click', onExit);
  dialog.addEventListener('cancel', event => {
    if (!expanded) return;
    event.preventDefault();
    onExit();
  });

  return {
    attach(nextWorld, spec) {
      world = nextWorld;
      panel.style.aspectRatio = spec.width + ' / ' + spec.height;
      surface = world.surface({ ...spec, pixels: 880, layer: projection }, panel);
      surface.setEnabled(visible);
    },
    setVisible,
    open({ view = 'garage', focus = true } = {}) {
      if (!GARAGE_VIEWS.some(section => section.id === view)) return;
      setVisible(true, view);
      if (enlargeFromWall !== view && (view !== requestedView || (!expanded && loading.hidden))) {
        if (loading.hidden) frame.contentWindow.location.replace(appUrl(view));
        else pendingHash = view;
      }
      requestedView = view;
      enlargeFromWall = null;
      if (!expanded) {
        expanded = true;
        // Close only the dialog. Reparenting the iframe would reload Garapp.
        if (dialog.open) dialog.close();
        wallButton.hidden = true;
        toolbar.hidden = false;
        panel.hidden = false;
        surface?.setOverlay(true);
        dialog.classList.add('is-expanded');
        document.body.classList.add('garage-screen-open');
        dialog.showModal();
      }
      if (focus) title.focus({ preventScroll: true });
    },
    close,
    isOpen: () => expanded,
    isExpanded: () => expanded,
    fallback() {
      withoutWorld = true;
      dialog.classList.add('is-fallback');
      if (!expanded) showWall();
    },
    snapshot: () => ({ open: expanded, visible, expanded, view: expanded ? requestedView : null }),
    inspect: () => ({ open: expanded, visible, expanded, view: expanded ? requestedView : null,
      launched: Boolean(frame), loaded: Boolean(frame) && loading.hidden }),
    destroy() {
      setVisible(false);
      surface?.remove();
      dialog.remove();
    }
  };
}
