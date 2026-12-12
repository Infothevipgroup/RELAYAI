export function createRepoEditor({ get, button, guard, notice, api, onAttach }) {
  const dialog = get("repo-dialog");
  const source = get("repo-source");
  let session;

  function dirty() {
    return Boolean(session?.file && source.value !== session.file.content);
  }

  function canDiscard() {
    return !session?.saving && (!dirty() || confirm("Discard the unsaved changes in this editor?"));
  }

  function renderFiles() {
    get("repo-files").replaceChildren(...session.files.map(path => {
      const item = button(path, guard(() => loadFile(path), "repo-status"), "repo-file-option");
      if (path === session.file?.path) item.setAttribute("aria-current", "true");
      return item;
    }));
  }

  function syncEditButtons() {
    const unavailable = session.loading || dirty();
    get("attach-repo").disabled = unavailable;
    get("request-edit").disabled = unavailable;
    get("review-repo").disabled = session.loading || !dirty();
  }

  function renderEditor() {
    const { file, review, saving, loading } = session;
    get("repo-empty").hidden = Boolean(file);
    get("repo-editor").hidden = !file || review !== null;
    get("repo-review").hidden = review === null;
    get("repo-file-name").textContent = file?.path || "";
    get("close-repo").disabled = saving;
    get("reload-file").disabled = loading;
    syncEditButtons();
    get("apply-repo").disabled = saving;
    get("back-repo").disabled = saving;
    renderFiles();
  }

  async function searchFiles() {
    const current = session;
    const search = ++current.search;
    const listing = await api("/api/repo/files", {
      projectId: current.project.id, filter: get("repo-search").value,
    });
    if (session !== current || search !== current.search) return;
    current.files = listing.files;
    get("repo-count").textContent = listing.count > listing.files.length
      ? "Showing " + listing.files.length + " of " + listing.count + " files"
      : listing.count + (listing.count === 1 ? " file" : " files");
    renderFiles();
  }

  function showReview() {
    if (!session?.file || !dirty()) return;
    session.review = source.value;
    get("repo-before").value = session.file.content;
    get("repo-after").value = session.review;
    get("repo-review-title").textContent = "Review " + session.file.path;
    renderEditor();
  }

  async function loadFile(path, proposal) {
    if (!canDiscard()) return;
    const current = session;
    const request = ++current.request;
    current.loading = true;
    notice("repo-status", "Opening file…");
    renderEditor();
    try {
      const file = await api("/api/repo/file", { projectId: current.project.id, path });
      if (session !== current || request !== current.request) return;
      current.file = file;
      current.review = null;
      source.value = file.content;
      notice("repo-status");
      if (proposal) {
        if (proposal.revision === file.revision) {
          source.value = proposal.replacement;
          showReview();
        } else {
          notice("repo-status", "The file changed after this edit was proposed. Review the current file before asking for a new edit.", true);
        }
      }
    } finally {
      if (session === current && request === current.request) {
        current.loading = false;
        renderEditor();
      }
    }
  }

  async function openRepo(project, proposal) {
    session = { project, files: [], file: null, review: null, request: 0, search: 0, saving: false, loading: false };
    get("repo-title").textContent = project.name;
    get("repo-location").textContent = project.repo;
    get("repo-search").value = "";
    get("repo-count").textContent = "Loading files…";
    source.value = "";
    notice("repo-status");
    renderEditor();
    dialog.showModal();
    await Promise.all([searchFiles(), proposal && loadFile(proposal.path, proposal)]);
  }

  function attach(edit) {
    if (!session.file || dirty()) return;
    const { path, revision } = session.file;
    onAttach({ path, revision, projectId: session.project.id, edit });
    dialog.close();
    get("prompt").focus();
  }

  get("repo-search-form").onsubmit = guard(async event => {
    event.preventDefault();
    await searchFiles();
  }, "repo-status");
  get("close-repo").onclick = () => { if (canDiscard()) dialog.close(); };
  dialog.oncancel = event => { if (!canDiscard()) event.preventDefault(); };
  dialog.onclose = () => { if (!dialog.open) session = null; };
  get("reload-file").onclick = guard(() => loadFile(session.file.path), "repo-status");
  source.oninput = syncEditButtons;
  get("attach-repo").onclick = guard(() => attach(false), "repo-status");
  get("request-edit").onclick = guard(() => attach(true), "repo-status");
  get("review-repo").onclick = showReview;
  get("back-repo").onclick = () => {
    session.review = null;
    renderEditor();
  };
  get("apply-repo").onclick = guard(async () => {
    const current = session;
    if (!current?.file || current.review === null || current.saving) return;
    current.saving = true;
    notice("repo-status");
    renderEditor();
    try {
      current.file = await api("/api/repo/save", {
        projectId: current.project.id, path: current.file.path, revision: current.file.revision, content: current.review,
      });
      source.value = current.file.content;
      current.review = null;
      notice("repo-status", "Saved to the repository.");
    } finally {
      current.saving = false;
      renderEditor();
    }
  }, "repo-status");

  return openRepo;
}
