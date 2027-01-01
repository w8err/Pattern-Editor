// ============================================================
//  몬스터 패턴 에디터 — 엔트리
//  ①단계: 폴더 열기 → 디렉토리 트리 → 엔티티 생성/선택/저장
// ============================================================
import * as store from './storage.js';
import * as model from './model.js';
import * as lib from './library.js';
import { TreeView } from './ui/tree.js';
import { Inspector } from './ui/inspector.js';
import { Playback } from './ui/stage.js';

const $ = (s) => document.querySelector(s);

const playback = new Playback({
  canvas: $('#pb-canvas'), controls: $('#pb-controls'),
  hud: $('#pb-hud'), scrub: $('#pb-scrub'),
});

const tree = new TreeView($('#tree'), {
  // 파일 전환은 막지 않는다. 각 파일의 편집(미저장) 상태는 메모리 캐시에 그대로 보존되고,
  // 저장은 상단 "💾 전체 저장"(또는 Ctrl+S)으로 한꺼번에 한다.
  onSelectFile: async (node) => {
    if (node === inspector.fileNode) return; // 이미 열려있는 파일 → 재로딩으로 편집 날리지 않음
    const key = nodeKey(node);
    try {
      let meta = entityCache.get(key);
      if (!meta) {
        const data = await readEntity(node);
        meta = { entity: model.deserialize(JSON.stringify(data)), node };
        entityCache.set(key, meta);
      } else {
        meta.node = node; // 트리 재생성으로 노드 객체가 새로 생긴 경우 최신화
      }
      registerDefDoc(meta.entity, node); // 정의 문서면 라이브러리에 (재)등록 → 해석 즉시 반영
      const wasDirty = dirtyKeys.has(key);
      inspector.load(meta.entity, node);
      if (wasDirty) inspector.markDirty(); // 캐시에 남아있던 미저장 상태 복원
    } catch (err) {
      toast('파일 읽기 실패: ' + err.message, true);
    }
  },
  onChange: () => syncManifest(), // 생성/삭제 후 manifest 자동 갱신
  onSelect: () => updateEntityClipUI(), // 선택 바뀌면 복사/붙여넣기 버튼 상태 갱신
});

// ── 공유 정의 문서(투사체.json / 지형.json) ──────────
const DEF_FILES = { projectiles: '투사체.json', terrains: '지형.json' };
const defNodes = { projectiles: null, terrains: null }; // 정의 파일 트리 노드(미저장 표시·저장용)
function registerDefDoc(doc, node) {
  if (doc?.kind === 'projectiles') { lib.registerProjDoc(doc); if (node) defNodes.projectiles = node; }
  else if (doc?.kind === 'terrains') { lib.registerTerrDoc(doc); if (node) defNodes.terrains = node; }
}
// 트리에서 정의 파일 노드 찾기(이름 기준)
function findFileNode(n, fname) {
  if (!n) return null;
  if (n.kind === 'file' && n.name === fname) return n;
  for (const c of n.children ?? []) { const r = findFileNode(c, fname); if (r) return r; }
  return null;
}
// 마운트/웹 로드 후: 두 정의 파일을 읽어 라이브러리에 등록(없으면 빈 문서). 해석이 항상 가능하게.
async function preloadDefs() {
  lib.resetDocs(); defNodes.projectiles = null; defNodes.terrains = null;
  for (const [kind, fname] of Object.entries(DEF_FILES)) {
    const node = findFileNode(tree.rootNode, fname);
    let doc = null;
    if (node) {
      const key = nodeKey(node);
      let meta = entityCache.get(key);
      if (!meta) { try { meta = { entity: model.deserialize(JSON.stringify(await readEntity(node))), node }; entityCache.set(key, meta); } catch {} }
      doc = meta?.entity;
    }
    if (!doc) doc = kind === 'projectiles' ? model.newProjLib() : model.newTerrLib();
    registerDefDoc(doc, node);
  }
}
function markDefDirty(kind) { // 정의 추가/수정 시 해당 파일 미저장 표시
  const node = defNodes[kind]; if (!node) return;
  const k = nodeKey(node); if (k) { dirtyKeys.add(k); tree.setDirty(node, true); }
  updateSaveAllUI();
}
// 기존 몬스터/보스에 박힌 정의를 전부 두 문서로 이전 + 파일에서 제거(미저장 → 전체 저장 필요)
async function consolidateAllDefs() {
  if (webMode || !localHandle) { toast('이전은 로컬 폴더에서만 가능', true); return; }
  if (!confirm('모든 몬스터/보스에 박힌 투사체, 지형 정의를 공유 문서로 모으고, 각 몬스터에서 제거합니다.\n끝나면 "전체 저장"으로 확정하세요. 계속할까요?')) return;
  let movedEnt = 0, added = 0;
  const walk = async (n) => {
    if (!n) return;
    if (n.kind === 'file' && !n.web) {
      const key = nodeKey(n);
      let meta = entityCache.get(key);
      if (!meta) { try { meta = { entity: model.deserialize(JSON.stringify(await readEntity(n))), node: n }; entityCache.set(key, meta); } catch { meta = null; } }
      const e = meta?.entity;
      if (e && (e.kind === 'monster' || e.kind === 'boss') && lib.hasLocalDefs(e)) {
        const r = lib.migrateEntity(e); added += r.added; movedEnt++;
        dirtyKeys.add(key); tree.setDirty(n, true);
      }
    }
    for (const c of n.children ?? []) await walk(c);
  };
  await walk(tree.rootNode);
  if (added) { markDefDirty('projectiles'); markDefDirty('terrains'); }
  updateSaveAllUI();
  // 현재 열린 인스펙터 갱신(정의 빠짐 반영)
  if (inspector.entity) inspector.render();
  toast(`이전: 몬스터 ${movedEnt}개, 정의 ${added}개 → 전체 저장하세요`);
}

// ── 엔티티(몬스터/보스/유저) 복사·붙여넣기 ──────────
//  클립보드 = localStorage(직렬화 텍스트). 붙여넣기는 로컬 폴더에서만(새 파일 생성 필요).
const ENT_CLIP = 'pattern-editor:entity-clip';
function saveEntityClip(text) { try { localStorage.setItem(ENT_CLIP, text); } catch {} }
function loadEntityClip() { try { return localStorage.getItem(ENT_CLIP); } catch { return null; } }
function updateEntityClipUI() {
  const sel = tree.selected;
  const copyBtn = $('#btn-copyent'), pasteBtn = $('#btn-pasteent');
  if (copyBtn) copyBtn.disabled = !(sel && sel.kind === 'file');
  if (pasteBtn) pasteBtn.disabled = !(loadEntityClip() && localHandle && !webMode);
}
async function copyEntity() {
  const n = tree.selected;
  if (!n || n.kind !== 'file') { toast('복사할 엔티티를 선택하세요', true); return; }
  try {
    const meta = entityCache.get(nodeKey(n)); // 편집중(미저장)이면 그 내용을 복사
    const ent = meta ? meta.entity : model.deserialize(JSON.stringify(await readEntity(n)));
    saveEntityClip(model.serialize(ent));
    updateEntityClipUI();
    toast('엔티티 복사됨: ' + ent.name);
  } catch (err) { toast('복사 실패: ' + err.message, true); }
}
async function pasteEntity() {
  if (webMode || !localHandle) { toast('붙여넣기는 로컬 폴더에서만 가능', true); return; }
  const raw = loadEntityClip(); if (!raw) return;
  let ent; try { ent = model.deserialize(raw); } catch { toast('클립 데이터 오류', true); return; }
  ent.id = model.uid(); // 새 엔티티 식별자
  try { await tree.addEntity(ent); updateEntityClipUI(); toast('붙여넣기 완료: ' + ent.name); }
  catch (err) { toast('붙여넣기 실패: ' + err.message, true); }
}

// ── 다중 파일 편집 세션: 편집 상태를 메모리에 보존 ──────────────
//  entityCache: 노드별 엔티티(편집중 객체)를 들고 있어 파일 전환에도 편집이 사라지지 않음.
//  dirtyKeys  : 미저장 파일 키 집합. 전체 저장 대상이자 저장 버튼 카운트의 출처.
const entityCache = new Map(); // key -> { entity, node }
const dirtyKeys = new Set();   // 미저장 노드 키

// 트리 재생성에도 안정적인 노드 식별 키(경로 기반).
function nodeKey(node) {
  if (!node) return null;
  if (node.virtual) return 'v:' + node.virtual;
  if (node.web) return 'w:' + node.path;
  const parts = []; for (let n = node; n; n = n.parent) parts.unshift(n.name);
  return 'l:' + parts.join('/');
}
function rememberOpen(entity, node) { const k = nodeKey(node); if (k) entityCache.set(k, { entity, node }); }
function resetSession() { entityCache.clear(); dirtyKeys.clear(); updateSaveAllUI(); } // 모드/폴더 전환 시 초기화

// 엔티티 1개를 실제 저장소에 기록(refresh/toast 없음). 저장 종류 문자열 반환.
async function persistEntityCore(entity, node) {
  // 정의 문서(투사체/지형): 고정 이름 파일 → 이름변경 없이 그 자리에 기록
  if (entity?.kind === 'projectiles' || entity?.kind === 'terrains') {
    if (node?.web) { store.saveWebEdit(node.path, model.serialize(entity)); return 'web'; }
    await store.writeFile(node.handle, model.serialize(entity));
    return 'local';
  }
  if (node?.virtual === 'default-user') {
    store.saveDefaultUser(model.serialize(entity));
    playback.setDefaultUser(defaultUserEntity());
    return 'user';
  }
  if (node?.web) {
    store.saveWebEdit(node.path, model.serialize(entity));
    return 'web';
  }
  const fh = await store.renameFile(node.parent.handle, node.name, entity.name, model.serialize(entity));
  node.name = fh.name; // 이름 변경 시 파일명 동기화(재저장 안전)
  return 'local';
}

// 편집한 모든 파일을 한 번에 저장.
async function saveAll() {
  if (!dirtyKeys.size) { toast('저장할 변경이 없습니다'); return; }
  const kinds = new Set(); let ok = 0;
  for (const key of [...dirtyKeys]) {
    const meta = entityCache.get(key);
    if (!meta) { dirtyKeys.delete(key); continue; }
    try {
      kinds.add(await persistEntityCore(meta.entity, meta.node));
      dirtyKeys.delete(key); tree.setDirty(meta.node, false); ok++;
    } catch (err) {
      toast(`저장 실패(${meta.entity?.name || '?'}): ${err.message}`, true);
    }
  }
  if (kinds.has('local')) { await tree.refresh(); await syncManifest(); }
  if (kinds.has('web')) refreshModeUI('web');
  await refreshUsers();
  if (inspector.fileNode && !dirtyKeys.has(nodeKey(inspector.fileNode))) inspector.setClean();
  updateSaveAllUI();
  if (ok) toast(`전체 저장 완료 (${ok}개)`);
}

// 전체 저장 버튼/카운트 갱신. (정의 문서도 일반 파일이라 dirtyKeys에 포함됨)
function updateSaveAllUI() {
  const n = dirtyKeys.size;
  const btn = $('#btn-saveall');
  if (btn) { btn.disabled = !n; btn.textContent = n ? `💾 전체 저장 (${n})` : '💾 저장됨'; }
  inspector.setSaveAllCount?.(n);
}

// 로컬(소유자) 폴더의 data/manifest.json을 실제 트리에 맞춰 다시 씀.
//  파일 생성/삭제/이름변경 때마다 호출 → '수동 gen-manifest 깜빡' 사고 방지.
//  웹 모드(fetch 읽기 전용)에선 쓸 수 없으므로 건너뜀.
async function syncManifest() {
  if (webMode || !localHandle) return;
  try { await store.regenManifest(localHandle); }
  catch (err) { toast('manifest 갱신 실패: ' + err.message, true); }
}

const inspector = new Inspector($('#inspector'), {
  // 단일 저장(내부용). 평소 저장은 onSaveAll(전체 저장)로 처리한다.
  onSave: async (entity, fileNode) => {
    try {
      const kind = await persistEntityCore(entity, fileNode);
      if (kind === 'local') { await tree.refresh(); await syncManifest(); }
      if (kind === 'web') refreshModeUI('web');
      await refreshUsers();
      const k = nodeKey(fileNode); if (k) dirtyKeys.delete(k);
      updateSaveAllUI();
      toast('저장됨: ' + entity.name);
    } catch (err) {
      toast('저장 실패: ' + err.message, true);
    }
  },
  onSaveAll: () => saveAll(),
  onEntityLoad: (entity) => playback.setEntity(entity),
  onLookChange: () => playback.render(),
  onPatternSelect: (pattern) => playback.setPattern(pattern),
  onDirtyChange: (fileNode, dirty) => {
    const k = nodeKey(fileNode);
    if (k) { if (dirty) dirtyKeys.add(k); else dirtyKeys.delete(k); }
    tree.setDirty(fileNode, dirty); // 미저장 표시
    updateSaveAllUI();
  },
  onConsolidate: () => consolidateAllDefs(), // 정의 문서에서 '기존 정의 전체 이전'
});

// ── 기본 유저: 폴더 없이 편집 가능, localStorage 보존 ──
//  저장된 값이 있으면 그걸, 없으면 코드 기본값(newUser). ✎ 버튼으로 편집.
function defaultUserEntity() {
  const raw = store.loadDefaultUserRaw();
  if (raw) { try { return model.deserialize(raw); } catch {} }
  const u = model.newUser(); u.name = '기본 유저';
  return u;
}
playback.setDefaultUser(defaultUserEntity());
playback.onPlayBlocked = (msg) => toast(msg);
playback.onEditDefaultUser = () => {
  const node = { virtual: 'default-user', name: '기본 유저' };
  const entity = defaultUserEntity();
  rememberOpen(entity, node);
  inspector.load(entity, node);
};

// ── 모드 세그먼트(배포/로컬) ──────────────────────
$('#mode-web').onclick = () => setMode('web');
$('#mode-local').onclick = () => setMode('local');
$('#btn-web-reset').onclick = async () => {
  if (!confirm('이 브라우저의 임시 편집을 모두 초기화할까요? (배포 데이터로 되돌아갑니다)')) return;
  store.clearWebEdits();
  inspector.entity = null; inspector.fileNode = null;
  inspector.el.innerHTML = '<div class="insp-empty">엔티티를 선택하세요</div>';
  await setMode('web');
  toast('로컬 편집 초기화됨');
};

// ── 툴바 ─────────────────────────────────────────
$('#btn-saveall').onclick = saveAll;
$('#btn-open').onclick = openFolder;
$('#btn-newfolder').onclick = () => tree.newFolder();
$('#btn-newboss').onclick = () => tree.newEntity('boss');
$('#btn-newmonster').onclick = () => tree.newEntity('monster');
$('#btn-newuser').onclick = () => tree.newEntity('user');
$('#btn-del').onclick = () => tree.deleteSelected();
$('#btn-copyent').onclick = copyEntity;
$('#btn-pasteent').onclick = pasteEntity;

// 확장 그룹 토글(버튼 오른쪽으로 하위 목록 펼침)
function makeExpander(btnSel, menuSel) {
  const btn = $(btnSel), menu = $(menuSel);
  btn.onclick = () => {
    const open = menu.hasAttribute('hidden');
    menu.toggleAttribute('hidden', !open);
    btn.classList.toggle('open', open);
  };
}
makeExpander('#btn-create', '#create-menu');
makeExpander('#btn-userdata', '#userdata-menu');

async function openFolder() {
  if (!store.isSupported()) {
    toast('이 브라우저는 File System Access API 미지원 (크롬/엣지 권장)', true);
    return;
  }
  try {
    const handle = await store.pickRoot();
    await mountRoot(handle);
  } catch (err) {
    if (err.name !== 'AbortError') toast('폴더 열기 실패: ' + err.message, true);
  }
}

// ── 데이터 소스 모드 ──────────────────────────────
//  'web'   = 배포 data/ (fetch 읽기 전용, 편집은 localStorage 오버레이)
//  'local' = 로컬 폴더 (FSA, 실제 .json 읽기/쓰기) — 소유자/편집자
let webMode = false;       // web 모드 여부(읽기 경로 분기에 사용)
let localHandle = null;    // 현재/마지막으로 연 로컬 폴더 핸들

// 모드 전환의 단일 진입점. 세그먼트 버튼·부팅·초기화에서 모두 이걸 호출.
async function setMode(mode) {
  resetSession(); // 모드 전환 시 편집 캐시/미저장 초기화(데이터 소스가 바뀜)
  if (mode === 'web') {
    const ok = await tryLoadWeb();
    if (!ok) { toast('배포 데이터를 불러올 수 없습니다 (data/manifest.json 없음)', true); refreshModeUI('local'); return; }
  } else {
    webMode = false;
    if (localHandle) await mountRoot(localHandle); // 이미 연 폴더가 있으면 그대로 다시 로드
    else showLocalEmpty();                          // 없으면 폴더 열기 유도
  }
  refreshModeUI(mode);
}

async function mountRoot(handle) {
  if (!(await store.verifyPermission(handle, true))) { toast('폴더 권한이 필요합니다', true); return; }
  resetSession(); // 폴더(루트) 전환 시 편집 캐시 초기화
  webMode = false; localHandle = handle;
  // 공유 정의 파일이 없으면 생성 → 트리에 보이도록.
  //  repo 루트를 열어도 루트가 아니라 data/ 안에 만든다. (data/ 없으면 = data를 직접 연 것 → 그 폴더에)
  let defDir = handle;
  try { defDir = await handle.getDirectoryHandle('data'); } catch {}
  await store.ensureRootFile(defDir, '투사체.json', model.serialize(model.newProjLib()));
  await store.ensureRootFile(defDir, '지형.json', model.serialize(model.newTerrLib()));
  const node = await store.buildTree(handle, null);
  tree.setRoot(node);
  await preloadDefs(); // 정의 문서 읽어 라이브러리 등록
  $('#root-name').textContent = handle.name;
  $('#hint').textContent = '';
  setReady(true);
  await refreshUsers();
  refreshModeUI('local');
}

// 로컬 모드인데 아직 폴더를 안 연 상태 — 빈 트리 + 안내
function showLocalEmpty() {
  tree.setRoot(null);
  tree.el.innerHTML = '<div class="tree-empty">📂 폴더를 열어 로컬 데이터를 편집하세요</div>';
  $('#root-name').textContent = '';
  $('#hint').textContent = '';
  setReady(false);
  playback.setUsers([]);
}

// 배포 사이트의 data/ 자동 로드(폴더 열기 없이 보기/플레이테스트). 성공 시 true.
async function tryLoadWeb() {
  const man = await store.fetchManifest();
  if (!man) return false;
  webMode = true;
  tree.setRoot(store.buildTreeFromManifest(man));
  await preloadDefs(); // 정의 문서(투사체.json/지형.json) fetch → 라이브러리 등록
  $('#root-name').textContent = ''; // 세그먼트가 이미 '배포 데이터'를 표시 → 중복 라벨 제거
  $('#hint').textContent = '읽기 전용, 편집은 이 브라우저에만 저장(공유 안 됨)';
  setReady(false); // 생성/삭제(파일 쓰기) 불가 — 편집·저장(localStorage)은 가능
  await refreshUsers();
  return true;
}

// 모드 세그먼트 하이라이트 + 액션 버튼(폴더 열기/다시 열기/편집 초기화) 노출 정리
function refreshModeUI(mode) {
  $('#mode-web').classList.toggle('on', mode === 'web');
  $('#mode-local').classList.toggle('on', mode === 'local');
  const mounted = mode === 'local' && !!localHandle;
  // 폴더 열기: 로컬 모드에서만. 미연결이면 primary로 강조.
  const open = $('#btn-open');
  open.style.display = mode === 'local' ? '' : 'none';
  open.classList.toggle('primary', !mounted);
  open.textContent = mounted ? '📂 다른 폴더' : '📂 폴더 열기';
  // 다시 열기: 로컬 모드 + 저장된 폴더 있고 + 아직 미연결일 때만(아래 tryRestore에서 표시 토글)
  if (mode !== 'local' || mounted) $('#btn-reconnect').style.display = 'none';
  else if (savedRoot) $('#btn-reconnect').style.display = '';
  // 로컬 편집 초기화: web 모드 + 오버레이 있을 때만
  $('#btn-web-reset').style.display = (mode === 'web' && store.hasWebEdits()) ? '' : 'none';
  updateEntityClipUI(); // 모드/마운트 변화 시 붙여넣기 가능 여부 갱신
}

// 파일 노드 읽기 — 웹(fetch/오버레이) vs FSA(handle) 통합
async function readEntity(node) {
  if (node.web) {
    const edits = store.loadWebEdits();
    if (edits[node.path]) return JSON.parse(edits[node.path]);
    return store.fetchEntity(node.path);
  }
  return store.readJson(node.handle);
}

// 트리에서 kind:'user' 파일을 모아 플레이백 AI 드롭다운에 전달
async function refreshUsers() {
  const users = [];
  const walk = async (n) => {
    if (!n) return;
    if (n.kind === 'file' && !(n.web && n.entKind && n.entKind !== 'user')) { // 웹은 manifest의 entKind로 미리 거름
      try { const d = await readEntity(n); if (d.kind === 'user') users.push({ name: n.name.replace(/\.json$/, ''), data: model.deserialize(JSON.stringify(d)) }); } catch {}
    }
    for (const c of n.children ?? []) await walk(c);
  };
  await walk(tree.rootNode);
  playback.setUsers(users);
}

// ── 세션 복원: 이전에 연 폴더 재연결(소유자/편집자) ──
let savedRoot = null; // 이전에 연 폴더 핸들(있으면 '다시 열기' 버튼 노출)
async function tryRestore() {
  if (!store.isSupported()) return;
  savedRoot = await store.getSavedRoot();
  if (savedRoot) {
    const btn = $('#btn-reconnect');
    btn.textContent = `↻ 다시 열기: ${savedRoot.name}`;
    btn.onclick = async () => {
      try { await mountRoot(savedRoot); } catch (err) { toast('재연결 실패: ' + err.message, true); }
    };
  }
}

function setReady(on) {
  for (const id of ['#btn-create', '#btn-newfolder', '#btn-newboss', '#btn-newmonster', '#btn-newuser', '#btn-del'])
    $(id).disabled = !on;
}

// ── 토스트 ───────────────────────────────────────
let toastTimer = null;
function toast(msg, err = false) {
  const t = $('#toast');
  t.textContent = msg; t.className = 'toast show' + (err ? ' err' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.className = 'toast'), 2600);
}

// ── 단축키: Ctrl+S 로 편집한 모든 파일 저장 ────────
window.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'S')) {
    e.preventDefault();
    saveAll();
  }
});

// ── 패널 크기 조절(좌우 드래그) ───────────────────
function makeResizer(handle, panel, grow) { // grow: 'left'=+dx, 'right'=-dx
  let sx = 0, sw = 0, max = 0, on = false;
  const mid = $('#inspector');
  handle.addEventListener('mousedown', (e) => {
    on = true; sx = e.clientX; sw = panel.getBoundingClientRect().width;
    max = sw + mid.getBoundingClientRect().width - parseFloat(getComputedStyle(mid).minWidth); // 가운데 칸이 줄 수 있는 만큼만 → 무대가 창 밖으로 밀려나지 않음
    document.body.style.cursor = 'col-resize'; e.preventDefault();
  });
  window.addEventListener('mousemove', (e) => {
    if (!on) return;
    const dx = e.clientX - sx, w = Math.max(200, Math.min(max, grow === 'left' ? sw + dx : sw - dx));
    panel.style.width = w + 'px'; panel.style.flexBasis = w + 'px'; // 무대 그림은 Playback이 칸 크기를 보고 스스로 맞춤
  });
  window.addEventListener('mouseup', () => { if (on) { on = false; document.body.style.cursor = ''; } });
}
makeResizer($('#rsz-side'), $('#sidebar'), 'left');
makeResizer($('#rsz-stage'), $('#stage'), 'right');

// 첫 화면: 첫 번째 보스(없으면 몬스터)를 BT 루프로 열어 둔다 → ▶ 한 번이면 움직인다(저절로 재생하진 않음).
async function openFirstEntity() {
  const find = (n, kind) => (n.kind === 'file' ? (n.entKind === kind ? n : null)
    : (n.children ?? []).reduce((hit, c) => hit || find(c, kind), null));
  const node = find(tree.rootNode, 'boss') || find(tree.rootNode, 'monster');
  if (!node) return;
  try {
    const entity = model.deserialize(JSON.stringify(await readEntity(node))); // 먼저 읽어 두면 여는 일은 기다림 없이 끝난다
    if (tree.selected?.kind === 'file') return; // 읽는 사이 다른 파일을 직접 골랐으면 그대로 둔다
    rememberOpen(entity, node);
    playback.setMode('bt');
    tree.openFile(node);
  } catch (err) { toast('파일 읽기 실패: ' + err.message, true); }
}

// ── 부팅: 이전 폴더 재연결 버튼 준비 → 배포 데이터로 시작 ──
setReady(false);
boot();
async function boot() {
  await tryRestore();                  // 소유자: 이전 폴더 기록 확인(다시 열기 버튼 준비)
  const web = await tryLoadWeb();      // 기본 진입: 배포 data/ 자동 로드(보기·플레이테스트·로컬 편집)
  if (web) {
    refreshModeUI('web');
    await openFirstEntity();
  } else if (savedRoot) {
    await setMode('local');            // 배포 데이터 없으나 이전 로컬 폴더 있음 → 로컬 모드로
  } else {
    refreshModeUI('local'); showLocalEmpty();
    if (!store.isSupported())
      $('#hint').textContent = '⚠ 데이터를 불러올 수 없습니다 (배포 사이트 또는 로컬 서버에서 실행하세요)';
  }
}
