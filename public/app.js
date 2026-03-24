'use strict';

/* ============================================================
   Constants & Configuration
   ============================================================ */
const STORAGE_KEY_PARTICIPANT = 'bracket_participantId';
const STORAGE_KEY_HOST_TOKEN  = 'bracket_hostToken';
const STORAGE_KEY_DISPLAY     = 'bracket_displayName';
const RECONNECT_GIVEUP_MS     = 30000;
const RESULT_DISPLAY_MS       = 2500;

/* ============================================================
   State
   ============================================================ */
const state = {
  bracketId: null,
  isHost: false,
  participantId: null,
  displayName: null,
  bracket: null,           // full bracket object from server
  currentMatchup: null,
  myVote: null,            // 'A' | 'B' | null
  timerDuration: null,
  timerRemaining: null,
  isLateJoiner: false,
  socket: null,
  reconnectTimer: null,
  confettiHandle: null,
};

/* ============================================================
   DOM References
   ============================================================ */
function $(id) {
  return document.getElementById(id);
}

const dom = {
  // Screens
  screenHome:     $('screen-home'),
  screenJoin:     $('screen-join'),
  screenLobby:    $('screen-lobby'),
  screenVoting:   $('screen-voting'),
  screenChampion: $('screen-champion'),
  screenKicked:   $('screen-kicked'),
  screenEnded:    $('screen-ended'),
  bracketPanel:   $('bracket-panel'),

  // Toast / banner
  toastContainer:    $('toast-container'),
  reconnectBanner:   $('reconnect-banner'),
  reconnectBannerTxt:$('reconnect-banner-text'),

  // Home
  createForm:    $('create-form'),
  bracketName:   $('bracket-name'),
  bracketNameErr:$('bracket-name-error'),
  hostName:      $('host-name'),
  hostNameErr:   $('host-name-error'),
  itemsBulk:     $('items-bulk'),
  itemsError:    $('items-error'),
  itemInput:     $('item-input'),
  addItemBtn:    $('add-item-btn'),
  itemCount:     $('item-count'),
  itemList:      $('item-list'),
  itemListEmpty: $('item-list-empty'),
  createBtn:     $('create-btn'),

  // Join
  joinBracketName: $('join-bracket-name'),
  joinForm:        $('join-form'),
  displayName:     $('display-name'),
  displayNameErr:  $('display-name-error'),
  joinBtn:         $('join-btn'),
  joinLoading:     $('join-loading'),
  joinNotFound:    $('join-not-found'),

  // Lobby
  lobbyHeading:      $('lobby-heading'),
  lobbyHostBadge:    $('lobby-host-badge'),
  shareLinkDisplay:  $('share-link-display'),
  shareBtn:          $('share-btn'),
  participantCount:  $('participant-count'),
  participantList:   $('participant-list'),
  hostControlsLobby: $('host-controls-lobby'),
  timerInput:        $('timer-input'),
  setTimerBtn:       $('set-timer-btn'),
  startBtn:          $('start-btn'),
  lobbyWaitingMsg:   $('lobby-waiting-msg'),

  // Voting
  votingHeading:    $('voting-heading'),
  timerBarWrap:     $('timer-bar-wrap'),
  timerBar:         $('timer-bar'),
  timerLabel:       $('timer-label'),
  roundLabel:       $('round-label'),
  voteProgress:     $('vote-progress'),
  lateJoinState:    $('late-join-state'),
  voteArea:         $('vote-area'),
  voteBtnA:         $('vote-btn-a'),
  voteBtnB:         $('vote-btn-b'),
  voteLabelA:       $('vote-label-a'),
  voteLabelB:       $('vote-label-b'),
  matchupResult:    $('matchup-result'),
  resultWinnerName: $('result-winner-name'),
  resultTiebreaker: $('result-tiebreaker'),
  viewBracketBtn:   $('view-bracket-btn'),
  closeMatchupBtn:  $('close-matchup-btn'),

  // Champion
  championHeading:    $('champion-heading'),
  championBracketName:$('champion-bracket-name'),
  shareResultBtn:     $('share-result-btn'),
  restartBtn:         $('restart-btn'),
  confettiCanvas:     $('confetti-canvas'),

  // Bracket panel
  bracketPanelClose: $('bracket-panel-close'),
  bracketPanelTitle: $('bracket-panel-title'),
  bracketTree:       $('bracket-tree'),
};

/* ============================================================
   Items list (home screen)
   ============================================================ */
let items = [];

function renderItems() {
  const fragment = document.createDocumentFragment();

  if (items.length === 0) {
    dom.itemListEmpty.hidden = false;
    dom.itemList.replaceChildren(dom.itemListEmpty);
    dom.itemCount.textContent = '0';
    dom.createBtn.disabled = true;
    return;
  }

  dom.itemListEmpty.hidden = true;

  items.forEach((item, index) => {
    const li = document.createElement('li');
    li.className = 'item-row';

    const num = document.createElement('span');
    num.className = 'item-row-num';
    num.textContent = String(index + 1);

    const text = document.createElement('span');
    text.className = 'item-row-text';
    text.textContent = item;
    text.title = item;

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'item-remove-btn';
    removeBtn.setAttribute('aria-label', 'Remove ' + item);
    removeBtn.textContent = '×';
    removeBtn.addEventListener('click', () => removeItem(index));

    li.appendChild(num);
    li.appendChild(text);
    li.appendChild(removeBtn);
    fragment.appendChild(li);
  });

  dom.itemList.replaceChildren(fragment);
  dom.itemCount.textContent = String(items.length);

  // Validate
  const valid = items.length >= 4 && dom.bracketName.value.trim().length > 0 && dom.hostName.value.trim().length > 0;
  dom.createBtn.disabled = !valid;

  // Items error
  if (items.length > 32) {
    showFieldError(dom.itemsError, 'Brackets work best with 4–32 items (max 32).');
  } else if (items.length > 0 && items.length < 4) {
    showFieldError(dom.itemsError, 'Add at least 4 items.');
  } else {
    hideFieldError(dom.itemsError);
  }
}

function addItem(text) {
  const trimmed = text.trim().slice(0, 100);
  if (!trimmed) return;
  if (items.includes(trimmed)) {
    showToast('Duplicate item — skipped.', 'info');
    return;
  }
  if (items.length >= 32) {
    showToast('Maximum 32 items reached.', 'error');
    return;
  }
  items.push(trimmed);
  renderItems();
}

function removeItem(index) {
  items.splice(index, 1);
  renderItems();
}

function parseBulkInput(value) {
  return value
    .split('\n')
    .map(s => s.trim().slice(0, 100))
    .filter(s => s.length > 0);
}

/* ============================================================
   Field error helpers
   ============================================================ */
function showFieldError(el, msg) {
  el.textContent = msg;
  el.hidden = false;
}

function hideFieldError(el) {
  el.textContent = '';
  el.hidden = true;
}

function validateCreateForm() {
  let valid = true;

  if (!dom.bracketName.value.trim()) {
    showFieldError(dom.bracketNameErr, 'Bracket name is required.');
    valid = false;
  } else {
    hideFieldError(dom.bracketNameErr);
  }

  if (!dom.hostName.value.trim()) {
    showFieldError(dom.hostNameErr, 'Your name is required.');
    valid = false;
  } else {
    hideFieldError(dom.hostNameErr);
  }

  if (items.length < 4) {
    showFieldError(dom.itemsError, 'Add at least 4 items.');
    valid = false;
  } else if (items.length > 32) {
    showFieldError(dom.itemsError, 'Maximum 32 items allowed.');
    valid = false;
  } else {
    hideFieldError(dom.itemsError);
  }

  return valid;
}

/* ============================================================
   Screen Manager
   ============================================================ */
const SCREENS = [
  'screen-home', 'screen-join', 'screen-lobby',
  'screen-voting', 'screen-champion', 'screen-kicked', 'screen-ended',
];

function showScreen(id) {
  SCREENS.forEach(screenId => {
    const el = document.getElementById(screenId);
    if (!el) return;
    if (screenId === id) {
      el.hidden = false;
      el.classList.add('active');
    } else {
      el.classList.remove('active');
      el.hidden = true;
    }
  });

  // Move focus to the screen's heading or first focusable element
  const screen = document.getElementById(id);
  if (!screen) return;

  const focusTarget = screen.querySelector('[tabindex="-1"]') || screen.querySelector('h1, h2');
  if (focusTarget) {
    if (!focusTarget.hasAttribute('tabindex')) {
      focusTarget.setAttribute('tabindex', '-1');
    }
    requestAnimationFrame(() => focusTarget.focus({ preventScroll: false }));
  }
}

/* ============================================================
   URL Routing
   ============================================================ */
function getBracketIdFromPath() {
  const match = window.location.pathname.match(/^\/bracket\/([a-zA-Z0-9_-]+)/);
  return match ? match[1] : null;
}

function initRouting() {
  const bracketId = getBracketIdFromPath();
  if (bracketId) {
    state.bracketId = bracketId;
    // Check if bracket exists before showing join screen
    fetchBracketInfo(bracketId);
  } else {
    showScreen('screen-home');
  }
}

async function fetchBracketInfo(bracketId) {
  showScreen('screen-join');
  try {
    const res = await fetch('/api/brackets/' + bracketId);
    if (res.status === 404) {
      dom.joinForm.hidden = true;
      dom.joinNotFound.hidden = false;
      return;
    }
    const data = await res.json();
    dom.joinBracketName.textContent = data.name || '';
    dom.joinForm.hidden = false;
    dom.joinNotFound.hidden = true;

    if (data.status === 'finished') {
      // Show ended screen with read-only results
      state.bracket = data;
      showScreen('screen-ended');
      return;
    }

    // Check for existing participantId (reconnect scenario)
    const existingId = sessionStorage.getItem(STORAGE_KEY_PARTICIPANT);
    const existingName = sessionStorage.getItem(STORAGE_KEY_DISPLAY);
    if (existingId && existingName) {
      state.participantId = existingId;
      state.displayName = existingName;
      initSocket(bracketId);
    }
  } catch (err) {
    dom.joinForm.hidden = true;
    dom.joinNotFound.hidden = false;
  }
}

/* ============================================================
   Socket.io Connection
   ============================================================ */
function initSocket(bracketId) {
  if (state.socket) {
    state.socket.disconnect();
  }

  const hostToken = sessionStorage.getItem(STORAGE_KEY_HOST_TOKEN) || undefined;

  state.socket = io({
    auth: { hostToken },
    reconnectionDelay: 1000,
    reconnectionDelayMax: 8000,
    reconnectionAttempts: Infinity,
  });

  bindSocketEvents(bracketId);
}

function bindSocketEvents(bracketId) {
  const socket = state.socket;

  socket.on('connect', () => {
    hideReconnectBanner();
    clearTimeout(state.reconnectTimer);

    // Emit join on initial connect or after reconnect when we have a display name
    if (state.displayName) {
      socket.emit('join', {
        bracketId,
        displayName: state.displayName,
        participantId: state.participantId || undefined,
      });
    }
  });

  socket.on('disconnect', () => {
    showReconnectBanner('Reconnecting…');
    state.reconnectTimer = setTimeout(() => {
      showReconnectBanner('Connection lost. Waiting…');
    }, RECONNECT_GIVEUP_MS);
  });

  socket.on('connect_error', () => {
    showReconnectBanner('Reconnecting…');
  });

  // ── Server → Client events ──────────────────────────────

  socket.on('bracket:state', (data) => {
    state.bracket = data;
    state.isHost = data.isHost === true;

    if (data.yourParticipantId) {
      state.participantId = data.yourParticipantId;
      sessionStorage.setItem(STORAGE_KEY_PARTICIPANT, data.yourParticipantId);
    }

    switch (data.status) {
      case 'lobby':
        renderLobby(data);
        showScreen('screen-lobby');
        break;
      case 'active':
        renderLobby(data); // keep lobby data fresh
        renderVoting(data);
        showScreen('screen-voting');
        break;
      case 'finished':
        renderChampion(data.champion, data.name);
        showScreen('screen-champion');
        break;
    }
  });

  socket.on('bracket:started', ({ currentRound, currentMatchup, matchup }) => {
    state.myVote = null;
    state.currentMatchup = matchup;
    renderMatchup(matchup, currentRound);
    showScreen('screen-voting');
  });

  socket.on('participant:joined', (data) => {
    const { displayName, participantCount, participants } = data;
    if (state.bracket) {
      state.bracket.participantCount = participantCount;
      if (participants) state.bracket.participants = participants;
    }
    if (data.participants) {
      renderParticipantList(data.participants, data.participantCount);
    } else {
      renderParticipantList(null, participantCount);
    }
    updateParticipantCount(participantCount);
  });

  socket.on('participant:left', ({ displayName, participantCount, participants }) => {
    if (state.bracket) state.bracket.participantCount = participantCount;
    renderParticipantList(participants || null, participantCount);
    updateParticipantCount(participantCount);
  });

  socket.on('participant:kicked', ({ participantId }) => {
    if (participantId === state.participantId) {
      showScreen('screen-kicked');
      socket.disconnect();
    }
  });

  socket.on('host:transferred', ({ newHostName }) => {
    showToast(newHostName + ' is now the host.', 'info');
    // Refresh state — server will send bracket:state after transfer
  });

  socket.on('host:promoted', ({ hostToken }) => {
    sessionStorage.setItem(STORAGE_KEY_HOST_TOKEN, hostToken);
    state.isHost = true;
    // Reconnect socket with new auth containing the hostToken
    const bracketId = state.bracketId;
    state.socket.disconnect();
    initSocket(bracketId);
    showToast('You are now the host!', 'info');
  });

  socket.on('matchup:active', ({ matchup, round, voteCount, eligibleVoters }) => {
    state.myVote = null;
    state.currentMatchup = matchup;
    state.isLateJoiner = matchup.isLateJoiner || false;
    renderMatchup(matchup, round);
    updateVoteProgress(voteCount, eligibleVoters);
    showScreen('screen-voting');
  });

  socket.on('matchup:voteUpdate', ({ voteCount, eligibleVoters }) => {
    updateVoteProgress(voteCount, eligibleVoters);
  });

  socket.on('matchup:closed', ({ matchup, winner, wasTieBreaker }) => {
    stopTimerDisplay();
    showMatchupResult(winner, wasTieBreaker);
  });

  socket.on('round:complete', ({ roundIndex, results }) => {
    if (state.bracket) {
      state.bracket.rounds = state.bracket.rounds || [];
    }
  });

  socket.on('bracket:champion', ({ champion, finalBracket }) => {
    if (state.bracket) {
      state.bracket.champion = champion;
      if (finalBracket) state.bracket.rounds = finalBracket.rounds;
    }
    setTimeout(() => {
      renderChampion(champion, state.bracket ? state.bracket.name : '');
      showScreen('screen-champion');
    }, RESULT_DISPLAY_MS);
  });

  socket.on('timer:tick', ({ secondsRemaining }) => {
    updateTimerDisplay(secondsRemaining);
  });

  socket.on('timer:expired', () => {
    stopTimerDisplay();
  });

  socket.on('error', ({ message }) => {
    showToast(message || 'An error occurred.', 'error');
  });
}

/* ============================================================
   Join a bracket
   ============================================================ */
function joinBracket(bracketId, displayName) {
  state.displayName = displayName;
  sessionStorage.setItem(STORAGE_KEY_DISPLAY, displayName);
  state.participantId = sessionStorage.getItem(STORAGE_KEY_PARTICIPANT) || undefined;

  if (!state.socket) {
    initSocket(bracketId);
    // connect handler will emit join
  } else {
    state.socket.emit('join', {
      bracketId,
      displayName,
      participantId: state.participantId || undefined,
    });
  }
}

function generateId() {
  // Lightweight ID for sessionStorage — not nanoid but sufficient client-side
  return Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 10);
}

/* ============================================================
   Host Controls
   ============================================================ */
function updateHostControls() {
  // Show/hide host-only elements based on current isHost state
  dom.lobbyHostBadge.hidden = !state.isHost;
  dom.hostControlsLobby.hidden = !state.isHost;
  dom.lobbyWaitingMsg.hidden = state.isHost;
  dom.closeMatchupBtn.hidden = !state.isHost;
  dom.restartBtn.hidden = !state.isHost;
}

/* ============================================================
   Render: Lobby
   ============================================================ */
function renderLobby(data) {
  dom.lobbyHeading.textContent = data.name || 'Lobby';
  dom.lobbyHostBadge.hidden = !state.isHost;

  const url = window.location.origin + '/bracket/' + data.id;
  dom.shareLinkDisplay.textContent = url;

  updateParticipantCount(data.participantCount || 0);
  renderParticipantList(data.participants, data.participantCount);

  if (state.isHost) {
    dom.hostControlsLobby.hidden = false;
    dom.lobbyWaitingMsg.hidden = true;
    if (data.timerSeconds) {
      dom.timerInput.value = String(data.timerSeconds);
    }
  } else {
    dom.hostControlsLobby.hidden = true;
    dom.lobbyWaitingMsg.hidden = false;
  }
}

function renderParticipantList(participants, count) {
  if (!participants) {
    updateParticipantCount(count || 0);
    return;
  }

  const list = Array.isArray(participants) ? participants : Object.values(participants);
  updateParticipantCount(list.length);

  const fragment = document.createDocumentFragment();
  list.forEach(p => {
    const li = document.createElement('li');
    li.className = 'participant-item';

    const avatar = document.createElement('div');
    avatar.className = 'participant-avatar';
    avatar.textContent = (p.displayName || '?').charAt(0).toUpperCase();

    const name = document.createElement('span');
    name.className = 'participant-name';
    name.textContent = p.displayName || 'Unknown';

    li.appendChild(avatar);
    li.appendChild(name);

    if (p.isHost) {
      const hostTag = document.createElement('span');
      hostTag.className = 'participant-host-tag';
      hostTag.textContent = 'Host';
      li.appendChild(hostTag);
    }

    if (state.isHost && p.participantId !== state.participantId) {
      const kickBtn = document.createElement('button');
      kickBtn.type = 'button';
      kickBtn.className = 'participant-kick-btn';
      kickBtn.textContent = 'Kick';
      kickBtn.setAttribute('aria-label', 'Kick ' + (p.displayName || 'participant'));
      kickBtn.addEventListener('click', () => {
        if (state.socket) {
          state.socket.emit('host:kick', { participantId: p.participantId });
        }
      });
      li.appendChild(kickBtn);
    }

    fragment.appendChild(li);
  });

  dom.participantList.replaceChildren(fragment);
}

function updateParticipantCount(count) {
  dom.participantCount.textContent = String(count || 0);
}

/* ============================================================
   Render: Voting Screen
   ============================================================ */
function renderVoting(data) {
  const round = data.currentRound || 0;
  const matchup = data.matchup || (data.rounds && data.rounds[round] && data.rounds[round].matchups[data.currentMatchup]);

  if (!matchup) return;

  state.currentMatchup = matchup;
  state.isLateJoiner = data.isLateJoiner || false;
  renderMatchup(matchup, round);

  if (data.voteCount !== undefined) {
    updateVoteProgress(data.voteCount, data.eligibleVoters);
  }

  if (data.timerSeconds) {
    state.timerDuration = data.timerSeconds;
  }
}

function renderMatchup(matchup, roundIndex) {
  const rounds = state.bracket ? (state.bracket.rounds || []) : [];
  const totalRounds = rounds.length || 1;
  const roundNum = (typeof roundIndex === 'number' ? roundIndex : 0) + 1;

  dom.votingHeading.textContent = state.bracket ? state.bracket.name : 'Voting';
  dom.roundLabel.textContent = 'Round ' + roundNum;

  dom.voteLabelA.textContent = matchup.itemA || 'TBD';
  dom.voteLabelB.textContent = matchup.itemB || 'TBD';

  dom.voteBtnA.setAttribute('aria-label', 'Vote for ' + (matchup.itemA || 'TBD'));
  dom.voteBtnB.setAttribute('aria-label', 'Vote for ' + (matchup.itemB || 'TBD'));

  // Reset vote state
  setVoteVisual(null);

  // Late joiner
  if (state.isLateJoiner) {
    dom.lateJoinState.hidden = false;
    dom.voteArea.hidden = true;
  } else {
    dom.lateJoinState.hidden = true;
    dom.voteArea.hidden = false;
  }

  dom.closeMatchupBtn.hidden = !state.isHost;
}

function updateVoteProgress(voteCount, eligibleVoters) {
  if (eligibleVoters === undefined || eligibleVoters === null) return;
  dom.voteProgress.textContent = voteCount + ' of ' + eligibleVoters + ' voted';
}

function setVoteVisual(choice) {
  state.myVote = choice;
  dom.voteBtnA.setAttribute('aria-pressed', choice === 'A' ? 'true' : 'false');
  dom.voteBtnB.setAttribute('aria-pressed', choice === 'B' ? 'true' : 'false');
}

function castVote(choice) {
  if (!state.socket || state.isLateJoiner) return;
  if (!state.currentMatchup) return;

  setVoteVisual(choice);

  state.socket.emit('vote', {
    matchupId: state.currentMatchup.id,
    choice,
  }, (ack) => {
    if (ack && ack.error) {
      showToast(ack.error, 'error');
      setVoteVisual(null);
      // retry once
      setTimeout(() => {
        state.socket.emit('vote', { matchupId: state.currentMatchup.id, choice });
      }, 1000);
    }
  });
}

/* ============================================================
   Matchup result interstitial
   ============================================================ */
function showMatchupResult(winner, wasTieBreaker) {
  dom.resultWinnerName.textContent = winner || '';
  dom.resultTiebreaker.hidden = !wasTieBreaker;
  dom.matchupResult.hidden = false;

  setTimeout(() => {
    dom.matchupResult.hidden = true;
  }, RESULT_DISPLAY_MS);
}

/* ============================================================
   Timer Display
   ============================================================ */
function updateTimerDisplay(secondsRemaining) {
  state.timerRemaining = secondsRemaining;
  const total = state.timerDuration || secondsRemaining;
  const pct = total > 0 ? (secondsRemaining / total) * 100 : 0;

  dom.timerBarWrap.hidden = false;
  dom.timerBar.style.width = pct + '%';

  dom.timerBar.classList.remove('warning', 'critical');
  dom.timerLabel.classList.remove('warning', 'critical');

  if (secondsRemaining <= 5) {
    dom.timerBar.classList.add('critical');
    dom.timerLabel.classList.add('critical');
    dom.timerLabel.textContent = 'Last chance!';
  } else if (secondsRemaining <= 10) {
    dom.timerBar.classList.add('warning');
    dom.timerLabel.classList.add('warning');
    dom.timerLabel.textContent = secondsRemaining + 's';
  } else {
    dom.timerLabel.textContent = secondsRemaining + 's';
  }
}

function stopTimerDisplay() {
  dom.timerBarWrap.hidden = true;
  dom.timerBar.style.width = '0%';
  dom.timerBar.classList.remove('warning', 'critical');
  dom.timerLabel.classList.remove('warning', 'critical');
  dom.timerLabel.textContent = '';
}

/* ============================================================
   Render: Champion
   ============================================================ */
function renderChampion(champion, bracketName) {
  dom.championHeading.textContent = champion || '';
  dom.championBracketName.textContent = bracketName || '';
  dom.restartBtn.hidden = !state.isHost;
  startConfetti();
}

/* ============================================================
   Bracket Panel
   ============================================================ */
let panelPreviousFocus = null;

function openBracketPanel() {
  if (!state.bracket) return;
  panelPreviousFocus = document.activeElement;
  dom.bracketPanelTitle.textContent = state.bracket.name || 'Bracket';
  renderBracketTree(state.bracket);
  dom.bracketPanel.hidden = false;

  // Focus trap
  const closeBtn = dom.bracketPanelClose;
  requestAnimationFrame(() => closeBtn.focus());

  document.addEventListener('keydown', bracketPanelKeydown);
}

function closeBracketPanel() {
  dom.bracketPanel.hidden = true;
  document.removeEventListener('keydown', bracketPanelKeydown);
  if (panelPreviousFocus) {
    panelPreviousFocus.focus();
    panelPreviousFocus = null;
  }
}

function bracketPanelKeydown(e) {
  if (e.key === 'Escape') {
    closeBracketPanel();
    return;
  }
  // Trap focus within panel
  if (e.key === 'Tab') {
    const focusable = Array.from(dom.bracketPanel.querySelectorAll(
      'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
    )).filter(el => !el.disabled);
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }
}

function renderBracketTree(bracket) {
  const rounds = bracket.rounds || [];
  if (rounds.length === 0) {
    dom.bracketTree.textContent = 'No rounds yet.';
    return;
  }

  const fragment = document.createDocumentFragment();

  rounds.forEach((round, roundIndex) => {
    const roundEl = document.createElement('div');
    roundEl.className = 'bracket-round';
    roundEl.setAttribute('role', 'group');
    roundEl.setAttribute('aria-label', 'Round ' + (roundIndex + 1));

    const roundLabel = document.createElement('div');
    roundLabel.className = 'bracket-round-label';
    if (roundIndex === rounds.length - 1 && round.matchups.length === 1) {
      roundLabel.textContent = 'Final';
    } else {
      roundLabel.textContent = 'Round ' + (roundIndex + 1);
    }
    roundEl.appendChild(roundLabel);

    round.matchups.forEach((matchup) => {
      const wrap = document.createElement('div');
      wrap.className = 'bracket-matchup-wrap';

      const matchupEl = document.createElement('div');
      matchupEl.className = 'bracket-matchup';
      if (matchup.status === 'active') {
        matchupEl.classList.add('bracket-matchup--active');
      }
      if (!matchup.itemA || !matchup.itemB) {
        matchupEl.classList.add('bracket-matchup--bye');
      }
      matchupEl.setAttribute('role', 'treeitem');

      matchupEl.appendChild(buildBracketSlot(matchup.itemA, matchup.winner, matchup.status));
      matchupEl.appendChild(buildBracketSlot(matchup.itemB, matchup.winner, matchup.status));

      wrap.appendChild(matchupEl);
      roundEl.appendChild(wrap);
    });

    fragment.appendChild(roundEl);
  });

  dom.bracketTree.replaceChildren(fragment);
}

function buildBracketSlot(item, winner, status) {
  const slot = document.createElement('div');
  slot.className = 'bracket-slot';

  if (!item) {
    slot.classList.add('bracket-slot--bye');
    const name = document.createElement('span');
    name.className = 'bracket-slot-name';
    name.textContent = 'Bye';
    slot.appendChild(name);
    return slot;
  }

  const name = document.createElement('span');
  name.className = 'bracket-slot-name';
  name.textContent = item;
  name.title = item;

  if (status === 'closed') {
    if (item === winner) {
      slot.classList.add('bracket-slot--winner');
      const check = document.createElement('span');
      check.className = 'bracket-slot-check';
      check.textContent = '✓';
      check.setAttribute('aria-hidden', 'true');
      slot.appendChild(name);
      slot.appendChild(check);
    } else {
      slot.classList.add('bracket-slot--loser');
      slot.appendChild(name);
    }
  } else {
    slot.appendChild(name);
  }

  return slot;
}

/* ============================================================
   Share
   ============================================================ */
function shareLink(url, title) {
  if (navigator.share) {
    navigator.share({ title, url }).catch(() => {
      copyToClipboard(url);
    });
  } else {
    copyToClipboard(url);
  }
}

function copyToClipboard(text) {
  if (navigator.clipboard) {
    navigator.clipboard.writeText(text).then(() => {
      showToast('Link copied to clipboard!', 'success');
    }).catch(() => {
      showToast('Could not copy link.', 'error');
    });
  } else {
    // Legacy fallback
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    try {
      document.execCommand('copy');
      showToast('Link copied to clipboard!', 'success');
    } catch {
      showToast('Could not copy link.', 'error');
    }
    document.body.removeChild(ta);
  }
}

/* ============================================================
   Toast Notifications
   ============================================================ */
function showToast(message, type = 'info') {
  const icons = { error: '⚠', success: '✓', info: 'ℹ' };

  const toast = document.createElement('div');
  toast.className = 'toast toast--' + type;
  toast.setAttribute('role', 'alert');

  const icon = document.createElement('span');
  icon.className = 'toast-icon';
  icon.setAttribute('aria-hidden', 'true');
  icon.textContent = icons[type] || icons.info;

  const msg = document.createElement('span');
  msg.className = 'toast-msg';
  msg.textContent = message;

  toast.appendChild(icon);
  toast.appendChild(msg);
  dom.toastContainer.appendChild(toast);

  const remove = () => {
    toast.classList.add('toast-out');
    toast.addEventListener('animationend', () => toast.remove(), { once: true });
  };

  setTimeout(remove, 3500);
}

/* ============================================================
   Reconnect Banner
   ============================================================ */
function showReconnectBanner(msg) {
  dom.reconnectBanner.hidden = false;
  dom.reconnectBannerTxt.textContent = msg;
}

function hideReconnectBanner() {
  dom.reconnectBanner.hidden = true;
}

/* ============================================================
   Confetti
   ============================================================ */
function startConfetti() {
  stopConfetti();
  const canvas = dom.confettiCanvas;
  const ctx = canvas.getContext('2d');

  function resize() {
    canvas.width = canvas.offsetWidth;
    canvas.height = canvas.offsetHeight;
  }
  resize();
  window.addEventListener('resize', resize);

  const COLORS = ['#6c63ff', '#ff6b6b', '#ffd93d', '#6bcb77', '#4d96ff', '#f9c74f'];
  const PARTICLE_COUNT = 80;

  const particles = Array.from({ length: PARTICLE_COUNT }, () => ({
    x: Math.random() * canvas.width,
    y: Math.random() * canvas.height - canvas.height,
    w: Math.random() * 10 + 5,
    h: Math.random() * 5 + 3,
    color: COLORS[Math.floor(Math.random() * COLORS.length)],
    tilt: Math.random() * 10 - 5,
    tiltAngle: 0,
    tiltAngleInc: Math.random() * 0.07 + 0.05,
    speedY: Math.random() * 3 + 1.5,
    speedX: Math.random() * 1.5 - 0.75,
  }));

  let rafId;
  function draw() {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    particles.forEach(p => {
      ctx.beginPath();
      p.tiltAngle += p.tiltAngleInc;
      p.x += p.speedX;
      p.y += p.speedY;
      p.tilt = Math.sin(p.tiltAngle) * 12;

      if (p.y > canvas.height + 20) {
        p.y = -p.h;
        p.x = Math.random() * canvas.width;
      }

      ctx.fillStyle = p.color;
      ctx.beginPath();
      ctx.moveTo(p.x + p.tilt + p.w / 4, p.y);
      ctx.lineTo(p.x + p.tilt, p.y + p.tilt + p.h / 4);
      ctx.lineTo(p.x + p.w + p.tilt, p.y + p.tilt + p.h / 4);
      ctx.lineTo(p.x + p.w + p.tilt - p.w / 4, p.y);
      ctx.fill();
    });
    rafId = requestAnimationFrame(draw);
  }

  draw();

  state.confettiHandle = { rafId, resize };

  // Stop after 6s to save battery
  setTimeout(() => stopConfetti(), 6000);
}

function stopConfetti() {
  if (state.confettiHandle) {
    cancelAnimationFrame(state.confettiHandle.rafId);
    window.removeEventListener('resize', state.confettiHandle.resize);
    state.confettiHandle = null;
    const canvas = dom.confettiCanvas;
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);
  }
}

/* ============================================================
   Event Listeners
   ============================================================ */

// --- Home: bulk paste ---
dom.itemsBulk.addEventListener('input', () => {
  const val = dom.itemsBulk.value;
  if (!val.trim()) return;
  const parsed = parseBulkInput(val);
  if (parsed.length === 0) return;

  parsed.forEach(text => addItem(text));
  dom.itemsBulk.value = '';
});

dom.itemsBulk.addEventListener('paste', (e) => {
  // Let input event handle it after paste
  setTimeout(() => {
    const val = dom.itemsBulk.value;
    const parsed = parseBulkInput(val);
    if (parsed.length > 0) {
      parsed.forEach(text => addItem(text));
      dom.itemsBulk.value = '';
    }
  }, 0);
});

// --- Home: individual add ---
dom.addItemBtn.addEventListener('click', () => {
  addItem(dom.itemInput.value);
  dom.itemInput.value = '';
  dom.itemInput.focus();
});

dom.itemInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    addItem(dom.itemInput.value);
    dom.itemInput.value = '';
  }
});

// --- Home: enable/disable create button on name changes ---
dom.bracketName.addEventListener('input', () => {
  if (dom.bracketName.value.trim()) hideFieldError(dom.bracketNameErr);
  renderItems(); // re-evaluate disabled state
});

dom.hostName.addEventListener('input', () => {
  if (dom.hostName.value.trim()) hideFieldError(dom.hostNameErr);
  renderItems();
});

// --- Home: create bracket ---
dom.createForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!validateCreateForm()) return;

  const name = dom.bracketName.value.trim();
  const hostName = dom.hostName.value.trim();

  dom.createBtn.disabled = true;
  dom.createBtn.textContent = 'Creating…';

  try {
    const res = await fetch('/api/brackets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, items: [...items], hostName }),
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      showToast(err.error || err.message || 'Failed to create bracket.', 'error');
      dom.createBtn.disabled = false;
      dom.createBtn.textContent = 'Create Bracket';
      return;
    }

    const data = await res.json();

    // Store host credentials
    sessionStorage.setItem(STORAGE_KEY_HOST_TOKEN, data.hostToken);
    sessionStorage.setItem(STORAGE_KEY_DISPLAY, hostName);

    state.bracketId = data.id;
    state.isHost = true;
    state.displayName = hostName;

    // Update URL without reload
    window.history.pushState({}, '', '/bracket/' + data.id);

    // Connect socket — the connect handler will emit join using state.displayName.
    // The server will assign a participantId and return it via bracket:state.
    initSocket(data.id);

  } catch (err) {
    showToast('Network error. Please try again.', 'error');
    dom.createBtn.disabled = false;
    dom.createBtn.textContent = 'Create Bracket';
  }
});

// --- Join form ---
dom.joinForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const name = dom.displayName.value.trim();
  if (!name) {
    showFieldError(dom.displayNameErr, 'Please enter your display name.');
    return;
  }
  hideFieldError(dom.displayNameErr);

  dom.joinBtn.disabled = true;
  dom.joinLoading.hidden = false;

  joinBracket(state.bracketId, name);
});

// --- Lobby: share button ---
dom.shareBtn.addEventListener('click', () => {
  if (!state.bracket) return;
  const url = window.location.origin + '/bracket/' + state.bracket.id;
  const title = 'Join my bracket: ' + state.bracket.name;
  shareLink(url, title);
});

// --- Lobby: set timer ---
dom.setTimerBtn.addEventListener('click', () => {
  const seconds = parseInt(dom.timerInput.value, 10);
  if (isNaN(seconds) || seconds < 5 || seconds > 300) {
    showToast('Timer must be between 5 and 300 seconds.', 'error');
    return;
  }
  if (state.socket) {
    state.socket.emit('host:setTimer', { seconds });
    state.timerDuration = seconds;
    showToast('Timer set to ' + seconds + 's.', 'success');
  }
});

// --- Lobby: start ---
dom.startBtn.addEventListener('click', () => {
  if (state.socket) {
    state.socket.emit('host:start', {});
    dom.startBtn.disabled = true;
    dom.startBtn.textContent = 'Starting…';
  }
});

// --- Voting: vote buttons ---
dom.voteBtnA.addEventListener('click', () => castVote('A'));
dom.voteBtnB.addEventListener('click', () => castVote('B'));

dom.voteBtnA.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    castVote('A');
  }
});

dom.voteBtnB.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    castVote('B');
  }
});

// --- Voting: close matchup (host) ---
dom.closeMatchupBtn.addEventListener('click', () => {
  if (state.socket) {
    state.socket.emit('host:closeMatchup', {});
  }
});

// --- Voting: view bracket ---
dom.viewBracketBtn.addEventListener('click', () => openBracketPanel());

// --- Champion: share result ---
dom.shareResultBtn.addEventListener('click', () => {
  if (!state.bracket) return;
  const champion = dom.championHeading.textContent;
  const url = window.location.href;
  const title = champion + ' won ' + (state.bracket.name || 'the bracket') + '!';
  shareLink(url, title);
});

// --- Champion: restart (host) ---
dom.restartBtn.addEventListener('click', () => {
  if (state.socket) {
    state.socket.emit('host:restart', {});
    stopConfetti();
  }
});

// --- Bracket panel: close ---
dom.bracketPanelClose.addEventListener('click', () => closeBracketPanel());

/* ============================================================
   Boot
   ============================================================ */
function boot() {
  // Render initial empty item list
  renderItems();

  // Routing
  initRouting();
}

document.addEventListener('DOMContentLoaded', boot);
