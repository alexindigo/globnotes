// SPDX-License-Identifier: LGPL-3.0-only
import { computed, nextTick, reactive, readonly, ref, shallowRef, watch } from "vue";
import { createUuid } from "../shared/uuid.ts";
import { identityOwnerKey } from "../shared/identity_session.ts";
import { apiErrorHandler, deleteNote, getNote } from "./api.js";
import { Note } from "./classes.js";
import { params } from "./constants.js";
import { directoryFromPath, getToastOptions, nextUntitledPath } from "./helpers.js";
import { editorStateFromFragment, parseFragment, viewLineFromFragment } from "./fragment.js";
import { publish, subscribe, TOPICS } from "./bus/index.js";
import { isActionAvailable } from "./modalState.js";
import { defaultEditorMode, setDefaultEditorMode } from "./editorPreferences.js";
import { basenameOf, encodeRewriteFiles, joinNotePath, newNoteTarget, notePath, pathBreadcrumbs } from "./notePath.js";
import { displayTitle, followedBasename } from "./noteTitle.js";
import { createIdentityNoteDraftStore, createNoteDraftStore } from "./noteDrafts.js";
import { createDraftSchedule } from "./draftSchedule.js";
import { readPathPrefix } from "./pathPrefix.js";
import { createNotePreview } from "./notePreview.js";
import { createNoteUrlSync } from "./noteUrlSync.js";
import { decideNavigation, noteResourceIdentity } from "./noteNavigationGate.js";
import { setBeforeUnloadConfirmation } from "./unloadGuard.js";
import { registerSessionParticipant } from "./sessionActions.js";
import { createNoteSaveOwner } from "./noteSaveOwner.js";
import { createNoteRenameLinks } from "./noteRenameLinks.js";
import { createNoteAttachments } from "./noteAttachments.js";
import { noteOperationError, noteSaveError } from "./noteErrors.js";
import { notePathError } from "./validators.js";
import { acquireVaultChanges } from "./vaultChanges.js";
import { reviewConflictTarget } from "./conflictNavigation.js";
import { createOperationOwner } from "./operationOwner.js";
import { createReadRetry } from "./readRetry.js";
import { bindContext, createSessionContext, retiredContext } from "./sessionContext.js";

// Ephemeral tab-session metadata, retained when the Note view is unmounted.
const conflictBanners = reactive(new Map());

/** Clean readers can replace their session; retained editors cannot. */
export function createIdentityNoteController({ session, prefix = readPathPrefix(), draftAdapters, ...adapters }) {
  let owner = identityOwnerKey(session.snapshot()), principal = session.snapshot().principal;
  const makeDrafts = () => createIdentityNoteDraftStore({ prefix, identity: session.snapshot, tokens: session.tokens, ...draftAdapters });
  let store = makeDrafts();
  const drafts = Object.fromEntries(["save", "base", "captureRecovery", "clear", "clearClean", "clearAcknowledged", "captureAcknowledgement", "release"].map(name => [name, (...args) => store[name](...args)]));
  const canRead = () => session.key() != null && session.snapshot().capabilities?.canRead === true;
  return createNoteController({ ...adapters, drafts, sessionKey: session.key, captureSession: session.capture, canRead,
    captureVault: session.captureVault, latestVault: session.latestVault,
    requestAuthentication: session.requestReauthentication, captureAuthentication: session.captureReauthentication,
    reloadRequired: () => session.state?.reloadRequired, ownerScope: () => identityOwnerKey(session.snapshot()),
    ownerCurrent: () => identityOwnerKey(session.snapshot()) === owner,
    rebindReader: () => {
      const current = session.snapshot().principal;
      if (!canRead() || principal?.kind === "account" && current?.kind === "account" && principal.id !== current.id) return false;
      store.release(); store = makeDrafts(); owner = identityOwnerKey(session.snapshot()); principal = current; return true;
    } });
}

const legacySessionKey = () => null;

/** Owns a mounted note's workflow. Views supply route/context readers, effects
 * and an editor port; all decisions and buffer ownership remain here. */
export function createNoteController({
  getContext, router, toast = { add() {} }, conflictInbox = null,
  read = getNote, remove = deleteNote,
  getLocation = () => window.location,
  defer = nextTick,
  publish: publishFact = publish, subscribe: subscribeAction = subscribe,
  actionAvailable = isActionAvailable,
  registerParticipant = registerSessionParticipant,
  setUnload = setBeforeUnloadConfirmation,
  drafts = createNoteDraftStore(),
  previewFactory = createNotePreview,
  saveOwnerFactory = createNoteSaveOwner,
  renameLinksFactory = createNoteRenameLinks,
  attachmentsFactory = createNoteAttachments,
  getEditorPreference = () => defaultEditorMode.value,
  saveEditorPreference = setDefaultEditorMode,
  acquireChanges = acquireVaultChanges,
  pageLifetime,
  failed = error => apiErrorHandler(error, toast),
  ownerId = createUuid(),
  sessionKey = legacySessionKey,
  canRead = () => true,
  captureSession, captureVault, latestVault,
  requestAuthentication, captureAuthentication,
  reloadRequired = () => false,
  ownerCurrent, rebindReader = () => false,
  ownerScope = () => getContext().principal ? identityOwnerKey(getContext()) : sessionKey(),
}) {
  const noteOwner = ref(ownerScope());
  const lifetime = createSessionContext({ key: sessionKey });
  const hasLiveSession = () => sessionKey === legacySessionKey || sessionKey() != null;
  const ownsNote = () => noteOwner.value === ownerScope();
  const hasNoteAuthority = () => !reloadRequired() && hasLiveSession() && ownsNote();
  const canModify = computed(() => hasNoteAuthority() && getContext().capabilities?.canEdit === true);
  const editorReadOnly = computed(() => !!reloadRequired());
  const isNewNote = computed(() => !getContext().path);
  const editMode = ref(false);
  const isSaveChangesModalVisible = ref(false);
  const isDeleteModalVisible = ref(false);
  const isDraftModalVisible = ref(false);
  const isNoteNotFound = ref(false);
  const loadStatus = ref("loading");
  const note = ref({});
  const vaultNotice = ref("");
  let deletedElsewhere = false;
  const conflictKey = path => JSON.stringify([ownerScope(), path]);
  const conflictOriginal = computed(() => ownsNote() && canRead() ? conflictBanners.get(conflictKey(note.value.path)) ?? "" : "");
  const viewerRevision = ref(0);
  const newPath = ref();
  const editBasename = ref("");
  const editFolder = ref("");
  const titleTouched = ref(false);
  const folderDatalistOptions = computed(() => {
    const dirs = new Set();
    for (const path of getContext().notePaths || []) {
      const dir = directoryFromPath(path);
      if (dir) dirs.add(dir);
    }
    return [...dirs].sort();
  });
  const noteDirName = computed(() => directoryFromPath(note.value.path || getContext().path || ""));
  const noteBasename = computed(() => {
    const path = note.value.path || getContext().path || "";
    return noteDirName.value ? basenameOf(path) : path;
  });
  const noteDirBreadcrumbs = computed(() => pathBreadcrumbs(noteDirName.value));
  const saveOwnerState = shallowRef({ pendingRenamePrompt: null });
  const renameAssetsModalVisible = computed(() => !!saveOwnerState.value.pendingRenamePrompt);
  const renameRefs = computed(() => saveOwnerState.value.pendingRenamePrompt?.refs ?? []);
  const renamePromptIdentity = computed(() => saveOwnerState.value.pendingRenamePrompt?.identity ?? null);
  const lastMovedFiles = ref([]);
  // Attachments that moved under a free "name N.ext" because the name was taken.
  const lastRenamedFiles = computed(() => lastMovedFiles.value.filter(file => file.renamed));
  const rewriteScanLink = computed(() => {
    const files = lastMovedFiles.value;
    return files.length ? `/_/search?${params.searchTerm}=*&rewriteFiles=${encodeRewriteFiles(files)}` : "";
  });
  const notify = (message, title, severity) => toast.add(getToastOptions(message, title, severity));
  const { updateRenamedLinks } = renameLinksFactory({
    ownsPath: path => saveOwner.ownsPath(path),
    updated: count => notify(`Updated links in ${count} note(s).`, "Links updated", "success"),
  });
  const { addImageBlobHook } = attachmentsFactory({
    getState: () => ({ requestedPath: newPath.value, path: getContext().path, identity: sessionKey(), canEdit: canModify.value }),
    capture: () => captureNote(),
    notify: ({ title, message, severity }) => notify(message, title, severity), failed,
  });
  // The port exposes editor capabilities, never a component or its DOM/state.
  let editor = null;
  const editorMode = ref(getEditorPreference());
  const editorInitialValue = ref("");
  let recoveryCandidate = null, recoveryGeneration = 0, pendingEditEntry = null;
  const editorInitialLine = ref(null);
  const editorLine = ref(null);
  const previewHtml = ref("");
  const previewPath = computed(() => newPath.value || getContext().path || "");
  const preview = previewFactory({
    getPath: () => previewPath.value,
    changed: ({ html }) => { previewHtml.value = html; },
  });
  const viewLine = ref(null);
  const unsavedChanges = ref(false);
  const contentRevision = ref(0), pathRevision = ref(0);
  let lastEditState = null;
  const queueState = shallowRef({ status: "idle", unresolved: false, queued: [], jobs: [], canDiscard: true });
  const saving = computed(() => ["preparing", "sending"].includes(queueState.value.status));
  const saveFeedback = computed(() => queueState.value.failure?.authenticationRequired
    ? "Not saved. Sign in to finish saving; your edits and pending saves are retained. Press Save to sign in again."
    : queueState.value.status === "paused"
    ? `Saving paused at submission ${queueState.value.failure?.submissionId}. ${queueState.value.queued.length} held saves; current edits are retained. ${queueState.value.failure?.certainty === 'unknown' ? 'The write outcome is unknown; do not resend it.' : queueState.value.failure?.certainty === 'known-committed' ? 'The write committed. Do not resend it.' : ''} ${queueState.value.failure?.message ?? ''}`
    : saving.value ? `Saving... ${queueState.value.queued.length} queued.` : vaultNotice.value);
  const saveChangesMessage = computed(() => queueState.value.unresolved
    ? "Save work is retained. Discard removes queued saves and current unsaved changes only when all sent writes have a known outcome."
    : "Do you want to save your changes?");
  let applyingAcknowledgement = false, mounted = false, draftWriteFailed = false;
  let releaseChanges = null, externalRead, pendingVaultEntry = null, pendingVaultReset = false;
  let vaultRefreshPending = false;
  let titleFollowTimer = null;
  const draftSchedule = createDraftSchedule(contentChangedHandler);
  let pendingNavTarget = null, admittedDeparture = null, pendingSessionDecision = null, pendingDecisionPromise = null;
  const resourceIdentity = computed(() => noteResourceIdentity(getContext().path, getContext().query));
  const captureSessionLifetime = () => {
    const application = captureSession?.(), local = lifetime.capture();
    return bindContext(() => hasNoteAuthority() && local() && (application?.() ?? true));
  };
  // Only a temporary projection gap can defer delivery. A live replacement,
  // loss of Edit, or an explicit reload leaves the receipt with its old FIFO.
  const awaitingProjection = () => !reloadRequired() && !hasLiveSession();
  function waitForSaveAuthority(signal) {
    if (signal.aborted || !awaitingProjection()) return null;
    return new Promise(resolve => {
      const done = () => { stop(); signal.removeEventListener("abort", done); resolve(); };
      const stop = watch(awaitingProjection, waiting => { if (!waiting) done(); }, { flush: "sync" });
      signal.addEventListener("abort", done, { once: true });
    });
  }
  const captureNote = () => captureSessionLifetime().bind(() => resourceIdentity.value);
  const reads = createOperationOwner({ owner: Object.freeze({ ownerId }), dispatch: path => read(path),
  });
  async function readOwned(path, current) {
    const operation = reads.operation("live", current);
    try {
      const response = await reads.dispatch(operation, path);
      const result = { ...response.value };
      if (!current()) throw retiredContext();
      return result;
    } finally { await reads.release(operation); }
  }
  const getVaultId = () => captureVault?.()?.target.id;
  const urlSync = createNoteUrlSync({
    router, ownerId, getLocation, getPath: () => getContext().path,
    ...(captureVault && { getVaultId, getSessionId: () => saveOwner.queueState()?.sessionId,
      resourceUrl: path => {
        const target = latestVault?.();
        return target && target.id === getVaultId() ? notePath(path, target) : null;
      } }),
    getState: () => ({ isNewNote: isNewNote.value, editMode: editMode.value,
      editorMode: editorMode.value, editorLine: editorLine.value, viewLine: viewLine.value }),
  });
  const saveOwner = saveOwnerFactory({
    ownerId, captureVault,
    requestAuthentication, captureAuthentication,
    capture: captureSessionLifetime,
    waitForAuthority: waitForSaveAuthority,
    getState: () => ({ note: note.value, isNewNote: isNewNote.value, requestedPath: newPath.value,
      contentRevision: contentRevision.value, pathRevision: pathRevision.value, identity: sessionKey(), ownerScope: ownerScope(), canEdit: canModify.value }),
    getBuffer: currentBuffer, isContentChanged: isDirty,
    applyNote: result => { note.value = new Note(result); },
    applyPath: path => { newPath.value = path; editBasename.value = basenameOf(path ?? ""); editFolder.value = directoryFromPath(path ?? ""); },
    applyContentAcknowledgement: content => {
      editorInitialValue.value = content;
      if (editorMode.value === "preview") schedulePreviewRefresh();
      if (editor) {
        applyingAcknowledgement = true;
        try {
          if (editor.applyAcknowledgement(content) === false) throw new Error("Editor declined applyAcknowledgement; saving is paused.");
        }
        finally { applyingAcknowledgement = false; }
      }
    },
    restoreContent: content => {
      editorInitialValue.value = content;
      if (editorMode.value === "preview") schedulePreviewRefresh();
      applyingAcknowledgement = true;
      try { editor?.setMarkdown(content); }
      finally { applyingAcknowledgement = false; }
    },
    publishTitle, setMovedFiles: files => { lastMovedFiles.value = files; },
    urlSync, updateRenamedLinks, drafts, requestDecision: requestNoteDecision,
    changed: state => {
      saveOwnerState.value = state; queueState.value = state.queue;
      if (pendingVaultEntry && !state.queue.inFlight && !["preparing", "sending"].includes(state.queue.status)) {
        const entry = pendingVaultEntry; pendingVaultEntry = null;
        const current = captureNote();
        Promise.resolve().then(() => { if (current()) onVaultChange(entry); });
      }
    },
    saved: (result, { originalPath }) => {
      externalRead = null;
      vaultRefreshPending = false;
      deletedElsewhere = false;
      vaultNotice.value = "";
      if (result.saveResult?.status === "conflict") conflictBanners.set(conflictKey(result.path), originalPath);
      if (result.saveResult?.status === "merged") notify("Merged with changes made elsewhere", "Note merged", "success");
      if (result.saveResult?.recreated) notify(`'${result.path}' was deleted elsewhere; your save re-created it`, "Note re-created", "success");
    },
    refreshDirtyState,
    invalid: message => notify(message, "Invalid", "error"),
    held: () => notify("This Save was captured and held. The queue is paused; no retry or resume was performed.", "Save held", "error"),
    failed: noteSaveFailure,
    draftFailed: error => {
      draftWriteFailed = true;
      notify(`Could not update local draft storage: ${error.message ?? error}. Server Save is still available.`, "Local draft unavailable", "warn");
    },
    ownsRetainedWork: () => !editorReadOnly.value && (ownerCurrent?.() ?? true),
    awaitingProjection: () => awaitingProjection() && editMode.value && ownsNote() && !lifetime.disposed,
  });

  function registerEditor(port) {
    if (port && typeof port.applyAcknowledgement !== "function") throw new Error("Editor port requires applyAcknowledgement");
    editor = port;
  }
  function currentBuffer() {
    const snapshot = editor?.getSnapshot?.();
    if (snapshot) return snapshot.ready ? snapshot.content : editorInitialValue.value;
    return editor ? editor.getMarkdown() : editorInitialValue.value;
  }
  function setEditorMode(mode, writeUrl = true) {
    if (!canModify.value || !editMode.value || mode === editorMode.value) return;
    if (writeUrl) return urlSync.changeFragment({ mode: mode === "wysiwyg" ? "edit" : "source" }, () => setEditorMode(mode, false), captureEditorIntent());
    urlSync.clearCaretSyncTimer();
    if (editorMode.value === "preview") preview.cancel();
    editorInitialValue.value = currentBuffer();
    editorMode.value = mode;
    saveEditorPreference(mode);
    publishFact(TOPICS.EDITOR_MODE_CHANGE, { mode });
    editorLine.value = null; editorInitialLine.value = null;
    if (mode === "preview") schedulePreviewRefresh();
  }
  function onEditorInput() {
    if (applyingAcknowledgement || editorReadOnly.value) return;
    contentRevision.value++;
    saveOwner.observeBuffer();
    refreshDirtyState(); draftSchedule.changed(); schedulePreviewRefresh(); scheduleTitleFollow(); publishTitle();
  }
  function schedulePreviewRefresh() {
    preview.schedule({ isActive: () => editorMode.value === "preview", getBuffer: () => editorInitialValue.value });
  }
  function refreshPreviewPath() {
    if (!editMode.value || editorMode.value !== "preview" || editorReadOnly.value) return;
    preview.cancel();
    schedulePreviewRefresh();
  }
  function onSourceSelection(line) { if (!editorReadOnly.value) { editorLine.value = line; urlSync.scheduleCaretSync(); } }

  // One opening of a note: its first read and the repeated ones after a lost
  // reply. Only the read repeats; init() owns what an opening resets.
  let pendingLoad = null;
  const loadRetry = createReadRetry(() => loadNote(pendingLoad), { lifetime: pageLifetime });
  const isLoading = () => loadStatus.value === "loading" || loadStatus.value === "retrying";
  async function loadNote(load) {
    if (!load.current()) return;
    // This read already contains every change announced before it.
    pendingVaultEntry = null; pendingVaultReset = false;
    try {
      const data = await readOwned(load.path, load.current);
      if (!load.current()) return;
      note.value = data; refreshDirtyState(); loadStatus.value = "loaded"; publishTitle(); enterEditFromFragment();
      viewLine.value = viewLineFromFragment(parseFragment(getLocation().hash));
      followPendingVaultChange();
    } catch (error) {
      if (load.current()) noteLoadFailed(error);
    }
  }
  function noteLoadFailed(error) {
    if (error.response?.status === 404) { isNoteNotFound.value = true; loadStatus.value = "loaded"; followPendingVaultChange(); return; }
    // While it is tried again, the page itself says so; only the end is reported.
    if (loadRetry.failed(error)) { loadStatus.value = "retrying"; return; }
    loadStatus.value = "failed"; failed(error);
  }

  function init() {
    if (lifetime.disposed || editorReadOnly.value || !hasLiveSession() || !canRead()) return;
    if (!ownsNote() && (editMode.value || queueState.value.unresolved)) return;
    noteOwner.value = ownerScope();
    if (urlSync.consumeAcknowledgedResource(getContext().path, saveOwner.queueState()?.sessionId)) return;
    cancelDraftRecovery();
    keepUnsavedText();
    newPath.value = undefined;
    clearEditTimers();
    saveOwner.reset();
    loadRetry.reset();
    lifetime.advanceProjection();
    externalRead = null; pendingVaultEntry = null; pendingVaultReset = false; vaultNotice.value = ""; deletedElsewhere = false;
    vaultRefreshPending = false;
    const isCurrentLoad = captureNote().bind(canRead);
    drafts.release();
    isNoteNotFound.value = false; loadStatus.value = "loading";
    if (getContext().path) {
      pendingLoad = { path: getContext().path, current: isCurrentLoad };
      return loadNote(pendingLoad);
    }
    const folder = getContext().query.folder || "", explicitTitle = getContext().query.path;
    const prefillTitle = explicitTitle || nextUntitledPath(getContext().notePaths || [], folder);
    newPath.value = prefillTitle; note.value = new Note({ path: prefillTitle });
    editMode.value = false; titleTouched.value = false;
    return defer(() => {
      if (!isCurrentLoad()) return;
      editHandler(); loadStatus.value = "loaded"; publishTitle();
    });
  }
  function toggleEditModeHandler() { if (!editorReadOnly.value) return editMode.value ? closeHandler() : editHandler(true); }
  function cancelDraftRecovery() {
    recoveryGeneration++;
    recoveryCandidate = null;
    isDraftModalVisible.value = false;
  }
  function editHandler(push = false, mode = getEditorPreference(), line = null) {
    // A second Edit action cannot replace an admitted entry or recovery.
    if (!canModify.value || editMode.value || recoveryCandidate || pendingEditEntry?.current()) return;
    const path = isNewNote.value ? newPath.value : note.value.path;
    if (!path || !isNewNote.value && (loadStatus.value !== "loaded" || path !== getContext().path)) return;
    if (captureVault && !captureVault()?.current()) return;
    cancelDraftRecovery();
    const generation = recoveryGeneration;
    // The fragment commit can replace the transport binding after sign-in.
    // Editor entry belongs to the live session and note in that same vault.
    const currentNote = captureNote().bind(() => note.value.path, getVaultId);
    const current = () => generation === recoveryGeneration && currentNote() && canModify.value;
    const intent = { mode, line, push, current };
    // This draft starts a new editor at revision zero.
    const recovered = drafts.captureRecovery(path, 0);
    if (recovered !== null) {
      recoveryCandidate = { ...intent, recovery: recovered };
      isDraftModalVisible.value = true;
    } else return initializeEditor(intent);
  }
  function resumeDraft() {
    const candidate = recoveryCandidate;
    if (!candidate?.current()) { cancelDraftRecovery(); return; }
    recoveryCandidate = null;
    isDraftModalVisible.value = false;
    return initializeEditor(candidate, candidate.recovery);
  }
  function discardRecoveredDraft() {
    const candidate = recoveryCandidate;
    if (!candidate?.current()) { cancelDraftRecovery(); return; }
    candidate.recovery.clear();
    recoveryCandidate = null;
    isDraftModalVisible.value = false;
    return initializeEditor(candidate);
  }
  function enterEditFromFragment(frag = parseFragment(getLocation().hash)) {
    const target = editorStateFromFragment(frag);
    if (!target || !canModify.value) return;
    return applyCommittedEditFragment(target);
  }
  function applyCommittedEditFragment({ mode, line }) {
    if (!recoveryCandidate) return editHandler(false, mode, line);
    // History now owns the editor target. Keep the candidate's original
    // note binding and recovered bytes and base.
    if (recoveryCandidate.current()) Object.assign(recoveryCandidate, { mode, line, push: false });
  }
  function captureDeparture() {
    const queueCurrent = saveOwner.captureDeparture();
    // Leaving a clean local editor needs no live vault grant. Logout can
    // retire the projection after settlement but before the router enters.
    const application = captureSession?.(), local = lifetime.capture();
    const current = bindContext(() => !reloadRequired() && ownsNote() && local() && (application?.() ?? true),
      () => resourceIdentity.value, () => contentRevision.value, () => pathRevision.value,
      () => editMode.value, () => editorMode.value, currentBuffer);
    return bindContext(() => current() && queueCurrent());
  }
  function captureEditorIntent() {
    const note = captureNote().bind(() => editMode.value, () => editorMode.value, () => saveOwner.queueState()?.sessionId);
    return bindContext(() => note() && canModify.value);
  }
  function navigationDecision(to) {
    const saveState = saveOwner.queueState();
    return decideNavigation({ ...urlSync.state(), ownerId, vaultId: getVaultId(),
      sessionId: saveState?.sessionId, activeSubmissionId: saveState?.active?.submissionId,
      resourceIdentity: resourceIdentity.value, editMode: editMode.value, editorMode: editorMode.value,
      canModify: canModify.value, queue: queueState.value, dirty: isDirty() }, to);
  }
  async function gateNavigation(to) {
    if (editorReadOnly.value) return false;
    const decide = () => navigationDecision(to);
    if (admittedDeparture?.fullPath === to.fullPath) {
      const { current } = admittedDeparture;
      admittedDeparture = null;
      return urlSync.stageRouteEffect(to, exitEditState, current);
    }
    let action = decide();
    if (action.type === "acknowledge") return urlSync.consumeAcknowledgementGuard(to);
    if (action.type === "allow") return true;
    if (action.type === "enter-edit") {
      return urlSync.stageRouteEffect(to, () => applyCommittedEditFragment(action), captureEditorIntent());
    }
    if (action.type === "view-line") { urlSync.stageRouteEffect(to, () => { viewLine.value = action.line; }); return true; }
    if (action.type === "sync-editor") {
      return urlSync.stageRouteEffect(to, () => {
        if (editorMode.value !== action.mode) setEditorMode(action.mode, false);
        if (action.line) {
          const current = captureEditorIntent();
          defer(() => { if (current() && router.currentRoute.value === to) editor?.selectLine?.(action.line); });
        }
      }, captureEditorIntent());
    }
    if (editMode.value) {
      if (!applyRename()) return false;
      action = decide();
    }
    if (action.type === "exit-edit") return urlSync.stageRouteEffect(to, exitEditState, captureDeparture());
    const navWasPop = getLocation().hash === to.hash;
    const target = { to, pop: navWasPop, sessionId: saveOwner.queueState()?.sessionId };
    pendingNavTarget = target;
    if (action.type === "settle") {
      settlePendingWrites().then(ok => {
        if (pendingNavTarget !== target || target.sessionId !== saveOwner.queueState()?.sessionId) return;
        if (!ok) { pendingNavTarget = null; return; }
        if (isDirty()) isSaveChangesModalVisible.value = true;
        else { pendingNavTarget = null; commitNavTarget(to, navWasPop); }
      });
    } else if (action.type === "prompt") isSaveChangesModalVisible.value = true;
    else pendingNavTarget = null;
    return false;
  }
  function requestNoteDecision() {
    if (pendingDecisionPromise) return pendingDecisionPromise;
    isSaveChangesModalVisible.value = true;
    pendingDecisionPromise = new Promise(resolve => { pendingSessionDecision = resolve; })
      .finally(() => { pendingDecisionPromise = null; });
    return pendingDecisionPromise;
  }
  function settlePendingWrites() { return applyRename() ? saveOwner.settle() : Promise.resolve(false); }
  function discardOwnedWork() { return saveOwner.discard(); }
  function resolveOwnedWork() { return applyRename() ? saveOwner.resolve() : Promise.resolve(false); }
  const disposeSessionParticipant = registerParticipant("note", {
    hasUnsavedChanges: isDirty, settlePending: settlePendingWrites, requestDecision: requestNoteDecision,
    needsRouteSettlement(to) {
      const action = navigationDecision(to).type;
      return ["prompt", "settle", "block"].includes(action) || action === "exit-edit" && newPath.value !== saveOwner.admittedPath();
    },
    retainForAuthentication: contentChangedHandler,
    save: saveForNavigation,
    discard({ departing = false } = {}) {
      if (!discardOwnedWork()) return false;
      if (!departing) exitEditState();
      return true;
    },
  });
  async function commitNavTarget(to, pop) {
    // A discarded new note still has no acknowledged baseline. Admit this
    // exact departure once rather than asking the new-note queue again.
    const admission = { fullPath: to.fullPath, current: captureDeparture() };
    admittedDeparture = admission;
    try {
      const failure = await (pop ? router.replace(to.fullPath) : router.push(to.fullPath));
      return !failure && router.currentRoute.value.fullPath === to.fullPath && !editMode.value;
    }
    finally { if (admittedDeparture === admission) admittedDeparture = null; }
  }
  function onSaveChoice(choice) {
    isSaveChangesModalVisible.value = false;
    if (pendingSessionDecision) {
      const resolve = pendingSessionDecision; pendingSessionDecision = null; resolve(choice); return;
    }
    if (pendingNavTarget) {
      const { to, pop } = pendingNavTarget; pendingNavTarget = null;
      if (choice === "cancel") return;
      const commit = () => commitNavTarget(to, pop);
      if (choice === "save") saveForNavigation().then(ok => { if (ok) commit(); });
      else if (discardOwnedWork()) commit();
      return;
    }
    if (choice === "save") saveHandler(true);
    else if (choice === "discard") {
      if (!discardOwnedWork()) return;
      exitEditState(); clearDraft(); router.push({ name: "home" });
    }
  }
  function initializeEditor(initial, recoveredDraft) {
    if (!initial.current()) return;
    if (initial.push) return publishEditEntry(initial, recoveredDraft);
    return enterEditMode(initial, recoveredDraft);
  }
  async function publishEditEntry(initial, recoveredDraft) {
    const { mode, line, current } = initial;
    pendingEditEntry = initial;
    try {
      return await urlSync.changeFragment({ mode: mode === "wysiwyg" ? "edit" : "source", line }, () => enterEditMode(initial, recoveredDraft), current);
    } finally {
      if (pendingEditEntry === initial) pendingEditEntry = null;
    }
  }
  function enterEditMode({ mode, line, current }, recoveredDraft) {
    if (!current() || editMode.value) return;
    const { content, base } = recoveredDraft ?? { content: note.value.content ?? "", base: note.value.content };
    newPath.value = note.value.path;
    editBasename.value = basenameOf(newPath.value || ""); editFolder.value = directoryFromPath(newPath.value);
    unsavedChanges.value = false; editorInitialValue.value = content;
    contentRevision.value = 0; pathRevision.value = 0; saveOwner.start(base);
    editorMode.value = mode;
    editorInitialLine.value = line; editorLine.value = line || null;
    editMode.value = true; refreshDirtyState();
    publishFact(TOPICS.NOTE_EDIT_START, { path: note.value.path });
  }
  function syncTitle() {
    if (editorReadOnly.value) return;
    pathRevision.value++; newPath.value = joinNotePath(editFolder.value, editBasename.value); refreshDirtyState();
  }
  function publishTitle() {
    const source = editMode.value ? currentBuffer() : (note.value.content ?? "");
    publishFact(TOPICS.NOTE_TITLE_CHANGED, { title: displayTitle(source, noteBasename.value) });
  }
  function scheduleTitleFollow() {
    if (!isNewNote.value || saveOwner.queueState()?.acknowledged || titleTouched.value) return;
    if (titleFollowTimer) clearTimeout(titleFollowTimer);
    titleFollowTimer = setTimeout(() => {
      titleFollowTimer = null;
      if (!isNewNote.value || saveOwner.queueState()?.acknowledged || titleTouched.value) return;
      const sanitized = followedBasename(currentBuffer());
      if (sanitized && sanitized !== editBasename.value) { editBasename.value = sanitized; syncTitle(); }
    }, 300);
  }
  function onTitleInput() { titleTouched.value = true; syncTitle(); }
  function applyRename() { return !editorReadOnly.value && (!editMode.value || saveOwner.rename()); }
  let deleteIntent = null;
  function captureDeletion() {
    return captureNote().bind(() => canModify.value, () => note.value.path);
  }
  async function deleteHandler() {
    const current = captureDeletion();
    if (!canModify.value || !await resolveOwnedWork() || !current()) return;
    deleteIntent = { current, path: note.value.path, version: note.value.version };
    isDeleteModalVisible.value = true;
  }
  async function deleteConfirmedHandler() {
    const { current, path, version } = deleteIntent ?? { current: captureDeletion(), path: note.value.path, version: note.value.version };
    deleteIntent = null;
    if (!path || !canModify.value || !current() || !await settlePendingWrites() || isDirty() || !current()) return;
    try {
      await remove(path, version);
      if (!current()) return;
      publishFact(TOPICS.NOTE_DELETE, { path }); if (!current()) return;
      exitEditState(); if (!current()) return;
      notify("Note deleted ✓", "Success", "success"); if (current()) router.push({ name: "home" });
    } catch (error) {
      if (!current()) return;
      showNoteError(error, noteOperationError(error));
      // Changed elsewhere: the note stays; show what is there now.
      if (current() && error?.response?.data?.code === "base_stale") return refreshFromVault();
    }
  }
  function saveHandler(close = false) {
    if (editorReadOnly.value) return null;
    if (!close) return saveOwner.save(deletedElsewhere);
    return saveAndClose();
  }
  async function saveAndClose() {
    if (!editMode.value) return false;
    if (!applyRename()) return false;
    const sessionId = saveOwner.queueState()?.sessionId;
    const receipt = saveOwner.save(deletedElsewhere);
    if (receipt?.held || !await resolveOwnedWork()) return false;
    if (sessionId !== saveOwner.queueState()?.sessionId) return false;
    return leaveEditor();
  }
  function refreshDirtyState() {
    const dirty = isDirty(), becameClean = unsavedChanges.value && !dirty;
    unsavedChanges.value = dirty; setUnload(dirty && (!editorReadOnly.value || draftWriteFailed));
    const fact = { path: newPath.value ?? note.value.path, revision: contentRevision.value,
       editing: editMode.value, unsaved: dirty, canSave: canModify.value && editMode.value && !notePathError(newPath.value) && queueState.value.status !== "paused" && !queueState.value.rebaseConflict };
    if (!lastEditState || Object.keys(fact).some(key => fact[key] !== lastEditState[key])) {
      lastEditState = fact;
      publishFact(TOPICS.NOTE_EDIT_STATE, fact);
    }
    if (becameClean && vaultRefreshPending && !deletedElsewhere) {
      vaultNotice.value = "This note changed elsewhere. Reloading saved content...";
      refreshFromVault();
    }
  }
  function noteSaveFailure(error) { showNoteError(error, noteSaveError(error, queueState.value.failure)); }
  function showNoteError(error, mapped) { if (mapped) notify(mapped.message, mapped.title, "error"); else failed(error); }
  async function closeHandler() {
    if (editorReadOnly.value || !await resolveOwnedWork()) return false;
    return leaveEditor();
  }
  function leaveEditor() {
    if (editorReadOnly.value || !editMode.value || isDirty() || queueState.value.unresolved) return false;
    if (isNewNote.value && !saveOwner.queueState()?.acknowledged?.path) {
      return commitNavTarget(router.resolve({ name: "home" }), false);
    }
    return urlSync.changeFragment(null, exitEditState, captureDeparture());
  }
  function exitEditState() {
    saveOwner.revokeRenamePrompt(); clearEditTimers();
    editMode.value = false; editorLine.value = null; editorInitialLine.value = null;
    refreshDirtyState();
    publishTitle(); publishFact(TOPICS.NOTE_EDIT_END, { path: note.value.path }); saveOwner.end();
  }
  async function saveForNavigation() {
    if (!applyRename() || !await saveOwner.saveForNavigation()) return false;
    return true;
  }
  // Every edit-session boundary retires the same owned delayed work. Preview
  // cancellation also fences an already-started render without blocking re-entry.
  function clearEditTimers() { draftSchedule.cancel(); clearSessionTimers(); }
  /** The delayed work that belongs to one session. A draft is owed beyond it. */
  function clearSessionTimers() {
    if (titleFollowTimer != null) clearTimeout(titleFollowTimer);
    titleFollowTimer = null;
    urlSync.clearCaretSyncTimer();
    preview.cancel();
  }
  function contentChangedHandler() {
    if (isDirty()) {
      if (editorReadOnly.value) return;
      unsavedChanges.value = true; setUnload(true);
      draftWriteFailed = false;
      saveOwner.persistDraft();
    } else { unsavedChanges.value = false; setUnload(false); (drafts.clearClean ?? clearDraft)(); }
  }
  /** The editor goes away: its unsaved text stays behind as a draft. Text the
   * user discarded is no longer in the buffer, and a saved one has no need. */
  function keepUnsavedText() {
    if (!isDirty()) return;
    const acknowledged = saveOwner.queueState()?.acknowledged;
    // A new note nobody typed in has no saved text to differ from.
    const untouched = acknowledged ? acknowledged.content : contentRevision.value ? undefined : "";
    if (currentBuffer() !== untouched) saveOwner.persistDraft();
  }
  function clearDraft() { drafts.clear(); }
  function openConflictOriginal() {
    const original = conflictOriginal.value;
    if (original) return router.push({ path: notePath(original), hash: "" });
  }
  function reviewConflict() { return router.push(reviewConflictTarget(conflictInbox, note.value.path)); }
  function openVaultPath() {
    // A proposed filename is not a vault identity. Only creation's receipt can
    // admit observation while its canonical route/prop update is still pending.
    if (isNewNote.value) return saveOwner.queueState()?.acknowledged?.path;
    return loadStatus.value !== "loaded" || isNoteNotFound.value ? getContext().path : note.value.path;
  }
  function followPendingVaultChange() {
    const entry = pendingVaultEntry, reset = pendingVaultReset;
    pendingVaultEntry = null; pendingVaultReset = false;
    if (reset) refreshFromVault();
    else if (entry) onVaultChange(entry);
  }
  async function refreshFromVault() {
    if (!hasNoteAuthority() || !canRead() || lifetime.disposed) return;
    const path = openVaultPath();
    if (!path) return;
    if (isLoading()) { pendingVaultReset = true; return; }
    if (loadStatus.value !== "loaded") return;
    externalRead = {};
    const version = note.value.version, current = captureNote().bind(() => externalRead, openVaultPath, canRead);
    try {
      const fresh = await readOwned(path, current);
      if (!current()) return;
      if (!deletedElsewhere && !isNoteNotFound.value && fresh.version && fresh.version === note.value.version) {
        vaultRefreshPending = false; vaultNotice.value = ""; return;
      }
      if (editMode.value && isDirty()) {
        vaultRefreshPending = true;
        vaultNotice.value = "This note changed elsewhere. Your changes will be merged when you save.";
        return;
      }
      if (note.value.version !== version) return;
      if (editMode.value) {
        editorInitialValue.value = fresh.content ?? "";
        if (editorMode.value === "preview") schedulePreviewRefresh();
        applyingAcknowledgement = true;
        try {
          if (editor?.applyAcknowledgement(fresh.content ?? "") === false) throw new Error("Editor declined external update");
        } finally { applyingAcknowledgement = false; }
        if (!current()) return;
        saveOwner.adopt(fresh);
      }
      if (!current()) return;
      note.value = fresh; isNoteNotFound.value = false; deletedElsewhere = false; viewerRevision.value++;
      vaultRefreshPending = false;
      publishTitle(); refreshDirtyState();
      vaultNotice.value = "";
      notify("Updated with changes from elsewhere", "Note updated", "info");
    } catch (error) {
      if (!current()) return;
      if (error.response?.status === 404) markDeletedElsewhere();
      else {
        if (vaultRefreshPending) vaultNotice.value = "This note changed elsewhere, but reload failed; the displayed version may be out of date.";
        failed(error);
      }
    }
  }
  function markDeletedElsewhere() {
    externalRead = null;
    vaultRefreshPending = false;
    deletedElsewhere = true;
    vaultNotice.value = editMode.value ? "Deleted elsewhere - saving will re-create it" : "This note was deleted elsewhere";
    if (!editMode.value) isNoteNotFound.value = true;
  }
  function onVaultChange(entry) {
    if (!hasNoteAuthority() || !canRead() || lifetime.disposed) return;
    const path = openVaultPath();
    if (!path || (entry.path !== `${path}.md` && entry.oldPath !== `${path}.md`)) return;
    if (isLoading()) { pendingVaultEntry = entry; return; }
    if (queueState.value.inFlight || ["preparing", "sending"].includes(queueState.value.status)) { pendingVaultEntry = entry; return; }
    if (entry.kind === "deleted" || (entry.kind === "renamed" && entry.oldPath === `${path}.md`)) { markDeletedElsewhere(); return; }
    if (!deletedElsewhere && !isNoteNotFound.value && entry.hash && entry.hash === note.value.version) return;
    if (editMode.value && isDirty()) {
      vaultRefreshPending = true;
      vaultNotice.value = "This note changed elsewhere. Your changes will be merged when you save.";
      return;
    }
    return refreshFromVault();
  }
  let editorActionUnsubs = [];
  function mount() {
    mounted = true;
    editorActionUnsubs = [
      subscribeAction(TOPICS.EDITOR_SAVE, () => { if (actionAvailable(TOPICS.EDITOR_SAVE)) saveHandler(false); }),
      subscribeAction(TOPICS.EDITOR_SAVE_CLOSE, () => { if (actionAvailable(TOPICS.EDITOR_SAVE_CLOSE)) saveHandler(true); }),
      subscribeAction(TOPICS.EDITOR_EXIT_EDIT, () => { if (actionAvailable(TOPICS.EDITOR_EXIT_EDIT)) closeHandler(); }),
      subscribeAction(TOPICS.EDITOR_TOGGLE_EDIT, () => {
        if (!actionAvailable(TOPICS.EDITOR_TOGGLE_EDIT)) return;
        if (editMode.value) closeHandler(); else if (canModify.value) editHandler(true);
      }),
      subscribeAction(TOPICS.EDITOR_TOGGLE_SOURCE_MODE, () => {
        if (!actionAvailable(TOPICS.EDITOR_TOGGLE_SOURCE_MODE)) return;
        if (editMode.value) setEditorMode(editorMode.value === "markdown" ? "wysiwyg" : "markdown");
      }),
      subscribeAction(TOPICS.VAULT_CHANGE, onVaultChange),
      subscribeAction(TOPICS.VAULT_RESET, refreshFromVault),
    ];
    const loading = init();
    releaseChanges = acquireChanges();
    return loading;
  }
  function createFromWikilink() { router.push(newNoteTarget({ path: getContext().path })); }
  function isDirty() {
    if (!editMode.value) return false;
    return queueState.value.unresolved || saveOwner.contentNeedsSave();
  }
  function routeHashChanged(hash) {
    if (editMode.value) return;
    const fragment = parseFragment(hash);
    if (recoveryCandidate && !editorStateFromFragment(fragment)) cancelDraftRecovery();
    viewLine.value = viewLineFromFragment(fragment, viewLine.value);
  }
  function captureEditorForRemount() { if (editMode.value && editorMode.value === "wysiwyg" && editor) editorInitialValue.value = currentBuffer(); }
  function dispose() {
    // First of all: what follows retires the authority to write it.
    keepUnsavedText();
    cancelDraftRecovery();
    lifetime.dispose();
    loadRetry.dispose();
    stopIdentity(); stopReload(); stopPreviewPath(); stopRecovery();
    urlSync.dispose();
    admittedDeparture = null;
    vaultRefreshPending = false;
    if (editMode.value) { editMode.value = false; refreshDirtyState(); }
    clearEditTimers();
    preview.dispose();
    externalRead = null; releaseChanges?.(); releaseChanges = null;
    const saving = saveOwner.dispose(); disposeSessionParticipant();
    if (pendingSessionDecision) { pendingSessionDecision("cancel"); pendingSessionDecision = null; }
    editorActionUnsubs.forEach(fn => fn()); editorActionUnsubs = [];
    return Promise.all([reads.dispose(), saving]);
  }
  const stopIdentity = watch(sessionKey, () => {
    cancelDraftRecovery();
    loadRetry.reset();
    lifetime.advanceProjection(); externalRead = null; clearSessionTimers();
    // Text typed before or between sessions is written by the next one. A
    // renewal doesn't put off what is already due.
    if (isDirty()) draftSchedule.changed(); else draftSchedule.cancel();
    saveOwner.revokeRenamePrompt();
    pendingVaultEntry = null; pendingVaultReset = false;
    if (ownerCurrent && !ownerCurrent() && !isDirty() && !queueState.value.unresolved && rebindReader()) editMode.value = false;
    if (!editMode.value && !queueState.value.unresolved) {
      note.value = {}; previewHtml.value = ""; loadStatus.value = "loading";
      if (mounted && sessionKey() != null) void init();
    }
    refreshDirtyState();
  }, { flush: "sync" });
  const stopReload = watch(editorReadOnly, retired => {
    if (!retired) return;
    cancelDraftRecovery();
    clearEditTimers();
    saveOwner.revokeRenamePrompt();
    isSaveChangesModalVisible.value = isDeleteModalVisible.value = false;
    if (pendingSessionDecision) { pendingSessionDecision("cancel"); pendingSessionDecision = null; }
    refreshDirtyState();
  }, { flush: "sync" });
  // Retire the old path's render before its next promise continuation.
  const stopPreviewPath = watch(previewPath, refreshPreviewPath, { flush: "sync" });
  const stopRecovery = watch([resourceIdentity, getVaultId, canModify], cancelDraftRecovery, { flush: "sync" });
  const state = readonly(reactive({
    canModify, editorReadOnly, isNewNote, editMode, isSaveChangesModalVisible, isDeleteModalVisible, isDraftModalVisible,
    isNoteNotFound, loadStatus, note, editBasename, editFolder, folderDatalistOptions,
    noteDirName, noteBasename, noteDirBreadcrumbs, renameAssetsModalVisible, renameRefs, renamePromptIdentity,
    lastMovedFiles, lastRenamedFiles, rewriteScanLink, editorMode, editorInitialValue, editorInitialLine, viewLine,
    previewHtml, unsavedChanges, saving, saveFeedback, saveChangesMessage, resourceIdentity,
    vaultNotice, conflictOriginal, viewerRevision,
  }));
  return { state, mount, init, dispose, registerEditor, isDirty, currentBuffer, gateNavigation,
    routeHashChanged, captureEditorForRemount, addImageBlobHook,
    toggleEditModeHandler, setEditorMode, onEditorInput, onSourceSelection, setEditMode: editHandler,
    syncTitle, onTitleInput, applyRename, deleteHandler, deleteConfirmedHandler, saveHandler, onSaveChoice,
    clearDraft, createFromWikilink, resumeDraft, discardRecoveredDraft, cancelDraftRecovery,
    openConflictOriginal, reviewConflict,
    confirmRename: saveOwner.confirmRename, cancelRename: saveOwner.cancelRename,
    setBasename: value => { editBasename.value = value; },
    setFolder: value => { editFolder.value = value; },
    setDecisionVisible(kind, value) {
      // ConfirmModal hides before emitting its decision. Visibility alone
      // does not consume the recovery candidate.
      const decisions = { save: isSaveChangesModalVisible, delete: isDeleteModalVisible, draft: isDraftModalVisible };
      decisions[kind].value = value;
    },
  };
}
