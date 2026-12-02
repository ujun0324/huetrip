// ─── CONSTANTS ───────────────────────────────────────────────
const PIN_COLORS = ['#0E9F6E','#1A56DB','#7E3AF2','#FF8800','#E02424','#0EA5E9','#D97706','#059669'];
const MODE_SPEED = { car: 60, transit: 30, walk: 5 };
const MODE_LABEL = { car: '자동차', transit: '대중교통', walk: '도보' };
const START_FIELD_LABEL = { start: '숙소', mid: '경유지', end: '도착지' };
const SUGGESTION_DELAY_MS = 120;
const AUTOCOMPLETE_NONCE = Math.random().toString(36).slice(2);

let currentMode = 'car';
let map = null;
let markers = [];
let placeMarkers = {};
let polylines = [];
let places = [
  { id: 1, value: '', type: 'start' },
  { id: 2, value: '', type: 'end' }
];
let idCounter = 3;
let optimizedOrder = [];
let suggestionTimer = null;
let suggestionRequestId = 0;
let activeSuggestionId = null;
let startSuggestionTimer = null;
let startSuggestionRequestId = 0;
let activeStartSuggestionIndex = null;
let composingPlaceIds = new Set();
let composingStartIndexes = new Set();
let suppressResolveIds = new Set();
let lastRouteSignature = '';
let routeFallbackNotified = false;
let allInfoWindows = [];
let routeOrderedPlaces = [];
let routeSegments = [];
let currentOpenInfoWindow = null;
let routeBounds = null;
// 여러 날 나누기 / 순서 직접 바꾸기
let dayPlan = null;            // { days: [{ places, segments, globalIdx, endStay }] } — 1일이면 null
let dayPlanToken = 0;
let currentDayView = 0;        // 0 = 전체, 1 = 1일차 ...
let manualOrderKeys = null;    // 손으로 정한 방문 순서 (장소 좌표 키 배열)
let optimalTotalMinutes = null;
let resultViewPlaces = [];     // 지금 목록에 보이는 장소 (전체 또는 하루치)
let resultViewSegments = [];
let mapViewPlaces = [];        // 지금 지도에 그려진 장소
let pendingAirportConfirmResolve = null;
let startPlaces = [
  { type: 'start', value: '' },
  { type: 'mid', value: '' },
  { type: 'end', value: '' }
];

function getStartInputId(index) {
  return `start-place-${AUTOCOMPLETE_NONCE}-${index}`;
}

// ─── MAP (구글 지도) ─────────────────────────────────────────
// 마커는 HTML 로 그리는 AdvancedMarker 를 쓰기 때문에 지도 ID 가 필요하다.
// 'DEMO_MAP_ID' 는 구글이 개발용으로 제공하는 ID 이고, 따로 만들었다면 .env 의 GOOGLE_MAP_ID 로 바꿀 수 있다.
let googleMapId = window._googleMapId || 'DEMO_MAP_ID';

function hasMap() {
  return !!map && typeof google !== 'undefined' && !!google.maps;
}

function createMapPolyline(options) {
  // 네이버의 strokeStyle(점선/짧은 대시)을 구글의 반복 아이콘으로 바꿔 그린다
  const { strokeStyle = 'solid', strokeLineCap, ...rest } = options;
  const config = { geodesic: false, clickable: false, ...rest };
  if (strokeStyle !== 'solid') {
    const weight = rest.strokeWeight || 4;
    const dot = strokeStyle === 'shortdot';
    config.icons = [{
      icon: dot
        ? { path: google.maps.SymbolPath.CIRCLE, scale: weight / 2.4, fillColor: rest.strokeColor, fillOpacity: 1, strokeOpacity: 0 }
        : { path: 'M 0,-1 0,1', strokeColor: rest.strokeColor, strokeOpacity: 1, strokeWeight: weight, scale: weight },
      offset: '0',
      repeat: dot ? `${weight * 2.6}px` : `${weight * 4}px`
    }];
    config.strokeOpacity = 0;
  }
  return new google.maps.Polyline(config);
}

function createHtmlMarker({ position, html, zIndex = 1 }) {
  const element = document.createElement('div');
  element.innerHTML = html.trim();
  const marker = new google.maps.marker.AdvancedMarkerElement({ map, position, content: element, zIndex });
  // 기존 코드가 쓰던 setMap / getPosition 이름을 그대로 쓸 수 있게 감싼다
  return {
    raw: marker,
    element,
    setMap(value) { marker.map = value; },
    getPosition() { return marker.position; },
    onClick(handler) { marker.addListener('click', handler); }
  };
}

function showMapNotice(message) {
  const container = document.querySelector('.map-container');
  if (!container || container.querySelector('.map-notice')) return;
  const notice = document.createElement('div');
  notice.className = 'map-notice';
  notice.innerHTML = message;
  container.appendChild(notice);
}

function startApp() {
  if (typeof google !== 'undefined' && google.maps) {
    map = new google.maps.Map(document.getElementById('map'), {
      center: { lat: 37.5665, lng: 126.9780 },
      zoom: 12,
      mapId: window._googleMapId || googleMapId,
      disableDefaultUI: true,
      scaleControl: true,
      clickableIcons: false,
      gestureHandling: 'greedy'
    });
  } else {
    showMapNotice(window._mapError || '구글 지도를 불러오지 못했어요.');
  }
  refreshMapLayout();
  window.addEventListener('resize', refreshMapLayout);
  bindAirportConfirm();
  ensureEditableMidSlot();
  renderPlaceList();
  renderStartPlaceList();
  applySharedRouteFromUrl();
};

function refreshMapLayout() {
  if (!hasMap()) return;
  requestAnimationFrame(() => google.maps.event.trigger(map, 'resize'));
}

function zoomMap(delta) {
  if (!map) return;
  const currentZoom = map.getZoom();
  map.setZoom(currentZoom + delta, true);
}

function fitFullRoute() {
  if (!map) return;
  if (routeBounds) {
    map.fitBounds(routeBounds, { top: 70, right: 80, bottom: 70, left: 80 });
    return;
  }
  if (Object.keys(placeMarkers).length) {
    fitPlaceMarkers();
    return;
  }
  showToast('먼저 경로를 계산해주세요.');
}

function bindAirportConfirm() {
  const dialog = document.getElementById('airport-confirm');
  if (!dialog) return;
  dialog.querySelectorAll('[data-airport-confirm]').forEach(button => {
    button.addEventListener('click', () => {
      dialog.classList.remove('active');
      if (!pendingAirportConfirmResolve) return;
      const resolve = pendingAirportConfirmResolve;
      pendingAirportConfirmResolve = null;
      resolve(button.dataset.airportConfirm === 'yes');
    });
  });
}

function askAirportInsertion() {
  const dialog = document.getElementById('airport-confirm');
  const message = document.getElementById('airport-confirm-message');
  if (!dialog || !message) return Promise.resolve(false);
  message.textContent = '나라간의 이동이 감지되었습니다. 경유지에 공항을 추가할까요?';
  dialog.classList.add('active');
  return new Promise(resolve => {
    pendingAirportConfirmResolve = resolve;
  });
}

function startDotColor(place, index) {
  if (place.type === 'start') return '#0E9F6E';
  if (place.type === 'end') return '#E02424';
  return PIN_COLORS[index % PIN_COLORS.length];
}

function renderStartPlaceList(focusIndex = null) {
  const container = document.getElementById('start-place-list');
  if (!container) return;

  container.innerHTML = '';
  startPlaces.forEach((place, index) => {
    const row = document.createElement('div');
    row.className = 'start-place-row';
    const midCount = startPlaces.slice(0, index + 1).filter(p => p.type === 'mid').length;
    const label = place.type === 'mid' ? `경유지 ${midCount}` : START_FIELD_LABEL[place.type];
    const placeholder = place.type === 'start' ? '숙소 검색'
      : place.type === 'end' ? '도착지 검색'
      : '들를 곳 검색';
    const color = startDotColor(place, index);
    const dotText = place.type === 'start' ? 'S' : place.type === 'end' ? 'E' : String(midCount);
    const inputId = getStartInputId(index);
    row.classList.add(`is-${place.type}`);
    if (place.type === 'end') row.classList.toggle('is-roundtrip', roundTrip);
    row.style.setProperty('--dot', color);
    row.innerHTML = `
      <span class="start-dot" aria-hidden="true">${dotText}</span>
      <label class="start-label" for="${inputId}">${label}</label>
      <div class="start-input-wrap">
        <input class="start-input" id="${inputId}" type="text"
          name="hue-start-${AUTOCOMPLETE_NONCE}-${index}" value="${escapeAttr(place.value)}" placeholder="${place.type === 'end' && roundTrip ? '숙소로 돌아와요' : placeholder}"
          ${place.type === 'end' && roundTrip ? 'readonly tabindex="-1"' : ''}
          autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false"
          data-lpignore="true" data-form-type="other"
          oncompositionstart="handleStartCompositionStart(${index})"
          oncompositionupdate="handleStartCompositionUpdate(${index}, this)"
          oncompositionend="handleStartCompositionEnd(${index}, this.value)"
          oninput="handleStartPlaceInput(${index}, this.value, event)"
          onfocus="handleStartPlaceInput(${index}, this.value)"
          onblur="hideStartSuggestionsSoon(${index})"
          onkeydown="if(event.key==='Enter'){ event.preventDefault(); submitStartRoute(); }"
        >
        ${place.type === 'start' ? `<button type="button" class="locate-btn" onclick="useCurrentLocationAsStart(this)" aria-label="현재 위치를 숙소로" title="현재 위치를 숙발지로">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="3.5"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/><circle cx="12" cy="12" r="8"/></svg>
        </button>` : ''}
        <div class="suggestions" id="start-suggestions-${index}"></div>
      </div>
    `;
    container.appendChild(row);
  });
  // 출발(초록)에서 도착(빨강)까지 방문지 색을 이은 세로선
  const colors = startPlaces.map(startDotColor);
  container.style.setProperty('--route-gradient', `linear-gradient(to bottom, ${colors.join(', ')})`);

  if (focusIndex !== null) {
    const input = document.getElementById(getStartInputId(focusIndex));
    if (input) {
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    }
  }
}

function handleStartCompositionStart(index) {
  composingStartIndexes.add(index);
}

function handleStartCompositionUpdate(index, input) {
  requestAnimationFrame(() => handleStartPlaceInput(index, input.value));
}

function handleStartCompositionEnd(index, value) {
  composingStartIndexes.delete(index);
  handleStartPlaceInput(index, value, null, true);
}

function handleStartPlaceInput(index, value, event = null, force = false) {
  if (!startPlaces[index]) return;
  const previousValue = startPlaces[index].value;
  startPlaces[index].value = value;
  if (previousValue !== value) startPlaces[index].place = null;

  activeStartSuggestionIndex = index;
  clearTimeout(startSuggestionTimer);

  const isComposing = !force && (event?.isComposing || composingStartIndexes.has(index));

  // 목록 구조를 바꾸는 re-render는 조합(한글 입력) 중에는 실행하지 않는다.
  // 조합 중에 DOM을 다시 그리면 입력 중이던 input이 교체되어 IME 조합이 끊긴다.
  if (!isComposing && startPlaces[index].type === 'mid') {
    normalizeStartMidInputs(index);
  }

  const query = value.trim();
  if (query.length < 2) {
    hideStartSuggestions(index);
    return;
  }

  renderStartSuggestionStatus(index, '검색 중...', true);
  startSuggestionTimer = setTimeout(() => fetchStartSuggestions(index, query), SUGGESTION_DELAY_MS);
}

function fetchStartSuggestions(index, query) {
  const requestId = ++startSuggestionRequestId;
  searchLocalPlaces(query)
    .then(data => {
      if (requestId !== startSuggestionRequestId || activeStartSuggestionIndex !== index) return;
      renderStartSuggestions(index, query, data);
    })
    .catch(() => {
      if (requestId !== startSuggestionRequestId || activeStartSuggestionIndex !== index) return;
      renderStartSuggestionStatus(index, '장소 검색 서버를 실행해주세요', false);
    });
}

function renderStartSuggestionStatus(index, message, isLoading = false) {
  const box = document.getElementById(`start-suggestions-${index}`);
  if (!box) return;
  box.innerHTML = `<div class="suggestion-empty${isLoading ? ' loading' : ''}">${escapeHTML(message)}</div>`;
  box.classList.add('active');
}

function renderStartSuggestions(index, query, addresses) {
  const box = document.getElementById(`start-suggestions-${index}`);
  if (!box) return;

  if (!addresses.length) {
    renderStartSuggestionStatus(index, '추천 장소가 없습니다', false);
    return;
  }

  box.innerHTML = '';
  sortSuggestionsByQuery(addresses, query).forEach((place) => {
    const resolved = localItemToPlace(place, query);
    const title = resolved.title;
    const category = stripTags(place.category || '');
    const address = resolved.address;
    const sub = [category, address].filter(Boolean).join(' · ');
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'suggestion-item';
    item.innerHTML = `
      <div class="suggestion-title">${highlightMatch(title, query)}</div>
      ${sub ? `<div class="suggestion-sub">${escapeHTML(sub)}</div>` : ''}
    `;
    item.addEventListener('mousedown', (event) => {
      event.preventDefault();
      selectStartSuggestion(index, resolved);
    });
    box.appendChild(item);
  });
  box.classList.add('active');
}

function selectStartSuggestion(index, place) {
  if (!startPlaces[index]) return;
  startPlaces[index].value = place.value;
  startPlaces[index].place = place;
  const input = document.getElementById(getStartInputId(index));
  if (input) input.value = place.value;
  hideStartSuggestions(index);

  // 왕복이면 도착지 칸에도 고른 숙소 이름을 그대로 보여준다 (입력 중 글자가 남지 않게)
  const lastIndex = startPlaces.length - 1;
  if (index === 0 && roundTrip && lastIndex > 0) {
    startPlaces[lastIndex].value = place.value;
    const lastInput = document.getElementById(getStartInputId(lastIndex));
    if (lastInput) lastInput.value = place.value;
  }

  if (startPlaces[index].type === 'mid') {
    normalizeStartMidInputs(index + 1);
  }
}

function hideStartSuggestionsSoon(index) {
  setTimeout(() => hideStartSuggestions(index), 120);
}

function hideStartSuggestions(index) {
  const box = document.getElementById(`start-suggestions-${index}`);
  if (box) {
    box.classList.remove('active');
    box.innerHTML = '';
  }
  if (activeStartSuggestionIndex === index) activeStartSuggestionIndex = null;
}

function normalizeStartMidInputs(focusIndex = null) {
  const endPlace = startPlaces[startPlaces.length - 1];
  const mids = startPlaces.slice(1, -1);
  const lastFilledIndex = mids.reduce((last, place, index) => (
    place.value.trim() ? index : last
  ), -1);
  const nextMids = mids.slice(0, Math.max(lastFilledIndex + 1, 1));

  if (!nextMids.length || nextMids[nextMids.length - 1].value.trim()) {
    nextMids.push({ type: 'mid', value: '' });
  }

  const nextPlaces = [startPlaces[0], ...nextMids, endPlace];
  if (nextPlaces.length !== startPlaces.length) {
    startPlaces = nextPlaces;
    renderStartPlaceList(focusIndex);
  }
}

function submitStartRoute() {
  if (roundTrip) {
    const first = startPlaces[0];
    startPlaces[startPlaces.length - 1] = { ...startPlaces[startPlaces.length - 1], value: first.value, place: first.place };
  }
  const startValue = startPlaces[0].value.trim();
  const endPlace = startPlaces[startPlaces.length - 1];
  const endValue = endPlace.value.trim();
  const midItems = startPlaces.slice(1, -1).filter(p => p.value.trim());

  if (!startValue || !endValue) {
    return showToast('숙소와 도착지를 입력해주세요.');
  }

  idCounter = 3;
  places = [
    createPlaceFromStartItem(startPlaces[0], 1, 'start'),
    ...midItems.map(item => createPlaceFromStartItem(item, idCounter++, 'mid')),
    createPlaceFromStartItem(endPlace, 2, 'end')
  ];
  clearPlaceMarkers();
  renderPlaceList();
  hideStartScreenWithTransition();
  optimizeRoute();
}

function createPlaceFromStartItem(item, id, type) {
  const place = {
    id,
    value: item.value.trim(),
    type
  };

  if (item.place) {
    place.value = item.place.value;
    place.lat = item.place.lat;
    place.lng = item.place.lng;
    place.addr = item.place.address || '';
    place.name = item.place.title || item.place.value;
    place.countryCode = item.place.countryCode || '';
    place.placeId = item.place.placeId || '';
  }

  return place;
}

// ─── MODE ────────────────────────────────────────────────────
function setMode(mode) {
  currentMode = mode;
  document.querySelectorAll('.t-tab').forEach(b => b.classList.toggle('active', b.dataset.mode === mode));
  moveTabIndicator();
  document.querySelectorAll('.start-mode').forEach(b => {
    b.classList.toggle('active', b.dataset.mode === mode);
    b.setAttribute('aria-checked', String(b.dataset.mode === mode));
  });
  if (canRecalculateRoute()) optimizeRoute();
}

// ─── PLACE LIST RENDER ───────────────────────────────────────
function renderPlaceList() {
  const container = document.getElementById('place-list');
  container.innerHTML = '';

  places.forEach((p, idx) => {
    const isStart = idx === 0;
    const isEnd = idx === places.length - 1;
    const isMid = !isStart && !isEnd;

    const dotColor = isStart ? '#0E9F6E' : isEnd ? '#E02424' : PIN_COLORS[idx % PIN_COLORS.length];
    const dotLabel = isStart ? 'S' : isEnd ? 'E' : idx;
    const placeholder = isStart ? '숙소' : isEnd ? '도착지' : `경유지 ${idx}`;
    const inputClass = isStart ? 'start' : isEnd ? 'end' : '';

    const row = document.createElement('div');
    row.className = 'place-row';
    row.dataset.id = p.id;

    row.innerHTML = `
      <div class="place-dot" style="background:${dotColor};width:22px;height:22px;font-size:9px;">${dotLabel}</div>
      <div class="place-input-wrap">
        <input class="place-input ${inputClass}" type="text" placeholder="${placeholder}"
          name="hue-place-${AUTOCOMPLETE_NONCE}-${p.id}" value="${escapeAttr(p.value)}" data-id="${p.id}"
          autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false"
          data-lpignore="true" data-form-type="other"
          onchange="resolveTypedPlace(${p.id}, this.value)"
          oncompositionstart="handlePlaceCompositionStart(${p.id})"
          oncompositionupdate="handlePlaceCompositionUpdate(${p.id}, this)"
          oncompositionend="handlePlaceCompositionEnd(${p.id}, this.value)"
          oninput="handlePlaceInput(${p.id}, this.value, event)"
          onfocus="handlePlaceInput(${p.id}, this.value)"
          onblur="hideSuggestionsSoon(${p.id})"
          onkeydown="if(event.key==='Enter'){ event.preventDefault(); resolveTypedPlace(${p.id}, this.value); }"
          ${isEnd && roundTrip ? 'readonly title="숙소로 돌아오는 왕복 코스예요"' : ''}
        >
        <div class="suggestions" id="suggestions-${p.id}"></div>
      </div>
      ${isMid ? `<button class="remove-btn" onclick="removePlace(${p.id})" title="삭제">✕</button>` : '<div style="width:22px;margin-bottom:8px;"></div>'}
    `;
    container.appendChild(row);
  });
}

function ensureEditableMidSlot() {
  const endIndex = places.length - 1;
  const mids = places.slice(1, endIndex);
  const hasEmptyMid = mids.some(p => !String(p.value || '').trim());
  if (hasEmptyMid) return false;

  const endPlace = places.pop();
  places.push({ id: idCounter++, value: '', type: 'mid' });
  places.push(endPlace);
  return true;
}

function updatePlace(id, value) {
  const p = places.find(p => p.id === id);
  if (!p) return;
  if (p.value === value) return;
  p.value = value;
  p.lat = null;
  p.lng = null;
  p.addr = '';
  p.name = '';
  p.countryCode = '';
  p.placeId = '';
  removePlaceMarker(id);
}

function handlePlaceCompositionStart(id) {
  composingPlaceIds.add(id);
}

function handlePlaceCompositionUpdate(id, input) {
  requestAnimationFrame(() => handlePlaceInput(id, input.value));
}

function handlePlaceCompositionEnd(id, value) {
  composingPlaceIds.delete(id);
  handlePlaceInput(id, value, null, true);
}

function handlePlaceInput(id, value, event = null, force = false) {
  updatePlace(id, value);
  activeSuggestionId = id;
  clearTimeout(suggestionTimer);

  const query = value.trim();
  if (query.length < 2) {
    hideSuggestions(id);
    return;
  }

  renderSuggestionStatus(id, '검색 중...', true);
  suggestionTimer = setTimeout(() => fetchSuggestions(id, query), SUGGESTION_DELAY_MS);
}

function fetchSuggestions(id, query) {
  const requestId = ++suggestionRequestId;
  searchLocalPlaces(query)
    .then(data => {
      if (requestId !== suggestionRequestId || activeSuggestionId !== id) return;
      renderSuggestions(id, query, data);
    })
    .catch(() => {
      if (requestId !== suggestionRequestId || activeSuggestionId !== id) return;
      renderSuggestionStatus(id, '장소 검색 서버를 실행해주세요', false);
    });
}

function renderSuggestionStatus(id, message, isLoading = false) {
  const box = document.getElementById(`suggestions-${id}`);
  if (!box) return;
  box.innerHTML = `<div class="suggestion-empty${isLoading ? ' loading' : ''}">${escapeHTML(message)}</div>`;
  box.classList.add('active');
}

function renderSuggestions(id, query, addresses) {
  const box = document.getElementById(`suggestions-${id}`);
  if (!box) return;

  if (!addresses.length) {
    renderSuggestionStatus(id, '추천 장소가 없습니다', false);
    return;
  }

  box.innerHTML = '';
  sortSuggestionsByQuery(addresses, query).forEach((place) => {
    const resolved = localItemToPlace(place, query);
    const title = resolved.title;
    const category = stripTags(place.category || '');
    const address = resolved.address;
    const sub = [category, address].filter(Boolean).join(' · ');
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'suggestion-item';
    item.innerHTML = `
      <div class="suggestion-title">${highlightMatch(title, query)}</div>
      ${sub ? `<div class="suggestion-sub">${escapeHTML(sub)}</div>` : ''}
    `;
    item.addEventListener('mousedown', (event) => {
      event.preventDefault();
      selectSuggestion(id, resolved);
    });
    box.appendChild(item);
  });
  box.classList.add('active');
}

function selectSuggestion(id, place) {
  setPlaceLocation(id, place);
  const input = document.querySelector(`input[data-id="${id}"]`);
  if (input) input.value = place.value;
  suppressResolveIds.add(id);
  if (ensureEditableMidSlot()) renderPlaceList();
  hideSuggestions(id);
}

function resolveTypedPlace(id, value) {
  const current = places.find(p => p.id === id);
  if (suppressResolveIds.has(id) && current && current.value === value) {
    suppressResolveIds.delete(id);
    return;
  }

  updatePlace(id, value);
  const query = value.trim();
  if (query.length < 2) {
    removePlaceMarker(id);
    return;
  }

  searchLocalPlaces(query)
    .then(items => {
      const first = items[0];
      if (!first) {
        removePlaceMarker(id);
        showToast(`"${query}" 위치를 찾을 수 없습니다.`);
        return;
      }

      setPlaceLocation(id, localItemToPlace(first, query));
      if (ensureEditableMidSlot()) renderPlaceList();

      const input = document.querySelector(`input[data-id="${id}"]`);
      if (input) input.value = places.find(p => p.id === id).value;
    })
    .catch(() => showToast('장소 검색 서버를 확인해주세요.'));
}

function searchLocalPlaces(query) {
  return fetch(`/api/local-search?query=${encodeURIComponent(query)}`)
    .then(response => {
      if (!response.ok) throw new Error('local-search failed');
      return response.json();
    })
    .then(data => Array.isArray(data.items) ? data.items : []);
}

function localItemToPlace(item, fallback) {
  const title = stripTags(item.title || fallback);
  const road = stripTags(item.roadAddress || '');
  const jibun = stripTags(item.address || '');
  const address = road || jibun;
  const lat = Number.isFinite(Number(item.lat)) ? Number(item.lat) : parseNaverCoord(item.mapy);
  const lng = Number.isFinite(Number(item.lng)) ? Number(item.lng) : parseNaverCoord(item.mapx);

  return {
    value: title,
    title,
    address,
    lat,
    lng,
    countryCode: String(item.countryCode || '').toLowerCase(),
    placeId: String(item.placeId || '')
  };
}

function hideSuggestionsSoon(id) {
  setTimeout(() => hideSuggestions(id), 120);
}

function hideSuggestions(id) {
  const box = document.getElementById(`suggestions-${id}`);
  if (box) {
    box.classList.remove('active');
    box.innerHTML = '';
  }
  if (activeSuggestionId === id) activeSuggestionId = null;
}

function setPlaceLocation(id, place) {
  const p = places.find(p => p.id === id);
  if (!p) return;

  p.value = place.value;
  p.lat = place.lat;
  p.lng = place.lng;
  p.addr = place.address || '';
  p.name = place.title || place.value;
  p.countryCode = place.countryCode || '';
  p.placeId = place.placeId || '';

  if (Number.isFinite(p.lat) && Number.isFinite(p.lng)) {
    renderPlaceMarker(p);
    fitPlaceMarkers();
  }
}

function renderPlaceMarker(place) {
  if (!map) return;
  removePlaceMarker(place.id);

  const idx = places.findIndex(p => p.id === place.id);
  const isStart = idx === 0;
  const isEnd = idx === places.length - 1;
  const color = isStart ? '#0E9F6E' : isEnd ? '#E02424' : PIN_COLORS[idx % PIN_COLORS.length];
  const label = isStart ? 'S' : isEnd ? 'E' : String(idx);
  const title = place.name || place.value;

  const markerContent = `
  <div style="
    position:relative;
    display:flex;
    flex-direction:column;
    align-items:center;
    cursor:pointer;
  ">
    <div style="
      background:${color};
      color:white;
      border-radius:50%;
      width:28px;
      height:28px;
      display:flex;
      align-items:center;
      justify-content:center;
      font-size:11px;
      font-weight:700;
      border:2px solid white;
      box-shadow:0 2px 6px rgba(0,0,0,0.25);
      font-family:'SUIT Variable','Noto Sans KR',sans-serif;
    ">
      ${label}
    </div>

    <div style="
      width:0;
      height:0;
      border-left:6px solid transparent;
      border-right:6px solid transparent;
      border-top:8px solid ${color};
      margin-top:-1px;
    "></div>
  </div>
`;

  placeMarkers[place.id] = createHtmlMarker({
    position: { lat: place.lat, lng: place.lng },
    html: markerContent
  });
}

function removePlaceMarker(id) {
  if (!placeMarkers[id]) return;
  placeMarkers[id].setMap(null);
  delete placeMarkers[id];
}

function clearPlaceMarkers() {
  Object.keys(placeMarkers).forEach(id => removePlaceMarker(id));
}

function rerenderPlaceMarkers() {
  clearPlaceMarkers();
  places
    .filter(p => Number.isFinite(p.lat) && Number.isFinite(p.lng))
    .forEach(renderPlaceMarker);
  fitPlaceMarkers();
}

function fitPlaceMarkers() {
  const located = places.filter(p => Number.isFinite(p.lat) && Number.isFinite(p.lng));
  if (!map || !located.length) return;

  if (located.length === 1) {
    map.setCenter(new google.maps.LatLng(located[0].lat, located[0].lng));
    map.setZoom(15);
    return;
  }

  const bounds = new google.maps.LatLngBounds();
  located.forEach(p => bounds.extend(new google.maps.LatLng(p.lat, p.lng)));
  map.fitBounds(bounds, { top: 80, right: 60, bottom: 80, left: 60 });
}

function removePlace(id) {
  if (places.length <= 2) return showToast('숙소와 도착지는 필수입니다.');
  removePlaceMarker(id);
  places = places.filter(p => p.id !== id);
  ensureEditableMidSlot();
  renderPlaceList();
  rerenderPlaceMarkers();
}

function removeEmptyMidPlaces() {
  const beforeCount = places.length;
  const lastIndex = places.length - 1;
  const removedIds = [];

  places = places.filter((place, index) => {
    const isRequiredEndpoint = index === 0 || index === lastIndex;
    const keep = isRequiredEndpoint || String(place.value || '').trim();
    if (!keep) removedIds.push(place.id);
    return keep;
  });

  if (!removedIds.length) return false;
  removedIds.forEach(removePlaceMarker);
  renderPlaceList();
  rerenderPlaceMarkers();
  return places.length !== beforeCount;
}

// ─── DISTANCE (Haversine) ────────────────────────────────────
function haversine(a, b) {
  const R = 6371;
  const dLat = (b.lat - a.lat) * Math.PI / 180;
  const dLng = (b.lng - a.lng) * Math.PI / 180;
  const h = Math.sin(dLat/2)**2 + Math.cos(a.lat*Math.PI/180)*Math.cos(b.lat*Math.PI/180)*Math.sin(dLng/2)**2;
  return R * 2 * Math.asin(Math.sqrt(h));
}

// ─── GREEDY TSP (start/end fixed) ────────────────────────────
function greedyTSP(coords) {
  if (coords.length <= 2) return coords.map((_, i) => i);
  const start = coords[0];
  const end = coords[coords.length - 1];
  const mids = coords.slice(1, -1).map((c, i) => ({ ...c, origIdx: i + 1 }));

  const order = [0];
  let current = start;

  while (mids.length > 0) {
    let bestIdx = 0, bestDist = Infinity;
    mids.forEach((m, i) => {
      const d = haversine(current, m);
      if (d < bestDist) { bestDist = d; bestIdx = i; }
    });
    const best = mids.splice(bestIdx, 1)[0];
    order.push(best.origIdx);
    current = best;
  }
  order.push(coords.length - 1);
  return order;
}

// ─── ROUTE ORDER OPTIMIZATION (start/end fixed) ──────────────
// 경유지 8개 이하: 모든 순서를 전수 탐색(가지치기)해 직선거리 합이 가장 짧은 순서를 찾음
// 경유지 9개 이상: 최근접 이웃으로 시작한 뒤 2-opt 로 교차 구간을 풀어 개선
// (실제 소요시간 행렬은 API 호출이 N² 개 필요해서, 무료 한도를 아끼려고 직선거리를 사용)
const EXACT_ORDER_LIMIT = 8;

function buildDistanceMatrix(coords) {
  return coords.map(a => coords.map(b => haversine(a, b)));
}

function routeCost(order, D) {
  let total = 0;
  for (let i = 0; i < order.length - 1; i++) total += D[order[i]][order[i + 1]];
  return total;
}

function twoOpt(order, D) {
  const route = order.slice();
  let improved = true;
  while (improved) {
    improved = false;
    for (let i = 1; i < route.length - 2; i++) {
      for (let k = i + 1; k < route.length - 1; k++) {
        const before = D[route[i - 1]][route[i]] + D[route[k]][route[k + 1]];
        const after = D[route[i - 1]][route[k]] + D[route[i]][route[k + 1]];
        if (after + 1e-9 < before) {
          const reversed = route.slice(i, k + 1).reverse();
          route.splice(i, reversed.length, ...reversed);
          improved = true;
        }
      }
    }
  }
  return route;
}

function optimizeOrder(coords) {
  const n = coords.length;
  if (n <= 3) return coords.map((_, i) => i);
  const D = buildDistanceMatrix(coords);
  let bestOrder = twoOpt(greedyTSP(coords), D);
  let bestCost = routeCost(bestOrder, D);
  const midCount = n - 2;
  if (midCount > EXACT_ORDER_LIMIT) return bestOrder;

  const end = n - 1;
  const used = new Array(n).fill(false);
  const current = [0];
  (function search(cost) {
    const last = current[current.length - 1];
    if (current.length === n - 1) {
      const total = cost + D[last][end];
      if (total < bestCost - 1e-9) {
        bestCost = total;
        bestOrder = [...current, end];
      }
      return;
    }
    for (let next = 1; next < end; next++) {
      if (used[next]) continue;
      const nextCost = cost + D[last][next];
      if (nextCost + D[next][end] >= bestCost) continue; // 가지치기
      used[next] = true;
      current.push(next);
      search(nextCost);
      current.pop();
      used[next] = false;
    }
  })(0);
  return bestOrder;
}

// ─── SEGMENT FETCH (mode별 + 캐시) ───────────────────────────
const segmentCache = new Map();
const WALK_SPEED_KMH = 4.5;
const WALK_API_MAX_KM = 15; // 직선거리가 이보다 길면 도보 API를 부르지 않고 추정치만 표시

function segmentCacheKey(mode, from, to) {
  return `${mode}|${from.lat.toFixed(6)},${from.lng.toFixed(6)}|${to.lat.toFixed(6)},${to.lng.toFixed(6)}`;
}

// ─── 국내 / 해외 구분 ────────────────────────────────────────
// 국내 구간은 카카오(대중교통·도보)와 네이버(자동차), 해외 구간은 구글 Routes API 로 계산한다.
function isInKorea(place) {
  const code = String(place?.countryCode || '').toLowerCase();
  if (code) return code === 'kr';
  const { lat, lng } = place || {};
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return true;
  // 국가 코드가 없을 때만 좌표로 판단 (규슈처럼 한국과 가까운 일본 지역은 제외)
  return lat >= 33 && lat <= 38.9 && lng >= 124.5 && lng <= 131.9 && (lat >= 34.8 || lng <= 129.4);
}

function isDomesticSegment(from, to) {
  return isInKorea(from) && isInKorea(to);
}

// 구글 지도 링크에 넘길 장소: 좌표만 넘기면 구글이 근처 건물 주소로 바꿔 보여줘서
// 이름이 엉뚱하게 뜨므로, 구글 place ID가 있으면 이름+ID, 없으면 이름+주소를 넘긴다.
function googlePlaceText(p, withId = !!p.placeId) {
  const name = String(p.name || p.value || '').trim();
  const addr = String(p.addr || '').trim();
  if (withId && name) return name;
  if (name && addr) return addr.includes(name) ? addr : `${name}, ${addr}`;
  return `${p.lat},${p.lng}`;
}

function googleMapsDirectionsUrl(from, to, mode, mids = []) {
  const travelmode = { car: 'driving', transit: 'transit', walk: 'walking' }[mode] || 'transit';
  const q = new URLSearchParams({ api: '1' });
  q.set('origin', googlePlaceText(from));
  if (from.placeId) q.set('origin_place_id', from.placeId);
  q.set('destination', googlePlaceText(to));
  if (to.placeId) q.set('destination_place_id', to.placeId);
  if (mids.length) {
    // place ID는 모든 경유지에 있을 때만 넘긴다 (개수가 경유지와 같아야 함). 아니면 이름+주소로
    const allIds = mids.every(p => p.placeId);
    q.set('waypoints', mids.map(p => googlePlaceText(p, allIds)).join('|'));
    if (allIds) q.set('waypoint_place_ids', mids.map(p => p.placeId).join('|'));
  }
  q.set('travelmode', travelmode);
  return `https://www.google.com/maps/dir/?${q.toString().replace(/\+/g, '%20')}`;
}

// 국내 구간은 구글 지도에서 자동차·도보 길찾기가 안 되므로 카카오맵으로 연결한다.
// 형식: https://map.kakao.com/link/by/{car|walk|traffic}/이름,위도,경도/... (경유지는 최대 5곳, 대중교통은 경유지 없음)
function kakaoMapDirectionsUrl(points, mode) {
  const by = { car: 'car', transit: 'traffic', walk: 'walk' }[mode] || 'car';
  const label = p => String(p.name || p.value || '장소').replace(/[,/]/g, ' ').trim() || '장소';
  const path = points.map(p => `${encodeURIComponent(label(p))},${p.lat},${p.lng}`).join('/');
  return `https://map.kakao.com/link/by/${by}/${path}`;
}

function segmentNavigationUrl(from, to, mode) {
  return isDomesticSegment(from, to)
    ? kakaoMapDirectionsUrl([from, to], mode)
    : googleMapsDirectionsUrl(from, to, mode);
}

async function getGoogleSegment(from, to, mode, options = {}) {
  try {
    const response = await fetch(`/api/google-route?${routeQuery(from, to)}&mode=${mode}`);
    if (!response.ok) throw new Error(await readApiError(response));
    const data = await response.json();
    if (!data.routes && data.status === 'OK') {
      return {
        dist: data.distance / 1000,
        duration: data.duration / 60,
        path: data.points,
        walkGuides: mode === 'walk' ? (data.guides || []) : undefined,
        provider: 'google'
      };
    }
    if (Array.isArray(data.routes) && data.routes.length) {
      const segment = buildTransitSegment({
        routes: data.routes,
        selected: 0,
        basis: data.basis,
        provider: 'google',
        searchedAt: data.searchedAt
      });
      segment.provider = 'google';
      return segment;
    }
    if (mode === 'transit') {
      // 구글은 일부 나라(예: 일본)의 대중교통 경로를 API 로 주지 않는다 → 구글 지도 앱/웹 링크로 안내
      const walkLike = haversine(from, to) < 1.2;
      return {
        ...straightLineSegment(from, to, walkLike ? 'walk' : 'transit'),
        transitUnavailable: true,
        googleMapsUrl: googleMapsDirectionsUrl(from, to, 'transit'),
        provider: 'google',
        fallback: false
      };
    }
    // 바다를 건너는 구간 등 경로가 없는 경우
    return { ...straightLineSegment(from, to, mode), noRoute: true, provider: 'google', fallback: false };
  } catch (error) {
    notifyFallback(`해외 경로를 가져오지 못해 직선거리로 추정합니다. (${error.message})`, options.silent);
    return { ...straightLineSegment(from, to, mode), provider: 'google' };
  }
}

async function getSegment(from, to, mode = currentMode, options = {}) {
  const key = segmentCacheKey(mode, from, to);
  if (segmentCache.has(key)) return segmentCache.get(key);
  let segment;
  if (!isDomesticSegment(from, to)) segment = await getGoogleSegment(from, to, mode, options);
  else if (mode === 'car') segment = await getDirections(from, to, mode, options);
  else if (mode === 'transit') segment = await getTransitSegment(from, to, options);
  else segment = await getWalkSegment(from, to, options);
  segment.mode = mode;
  if (!segment.fallback) segmentCache.set(key, segment);
  return segment;
}

function straightLineSegment(from, to, mode) {
  const dist = haversine(from, to);
  const speed = mode === 'walk' ? WALK_SPEED_KMH : MODE_SPEED[mode];
  return { dist, duration: (dist / speed) * 60, fallback: true, estimated: true };
}

function notifyFallback(message, silent) {
  if (silent) return;
  if (!routeFallbackNotified) {
    routeFallbackNotified = true;
    showToast(message);
  }
}

async function readApiError(response) {
  try {
    const data = await response.json();
    return data.error || `HTTP ${response.status}`;
  } catch (e) {
    return `HTTP ${response.status}`;
  }
}

function routeQuery(from, to) {
  return new URLSearchParams({ sx: from.lng, sy: from.lat, ex: to.lng, ey: to.lat }).toString();
}

async function getWalkSegment(from, to, options = {}) {
  if (haversine(from, to) > WALK_API_MAX_KM) {
    return { ...straightLineSegment(from, to, 'walk'), tooFar: true, fallback: false };
  }
  try {
    const response = await fetch(`/api/walk?${routeQuery(from, to)}`);
    if (!response.ok) throw new Error(await readApiError(response));
    const data = await response.json();
    if (data.status !== 'OK') {
      if (data.status === 'SAME_POINT') return { dist: 0, duration: 0, walkGuides: [] };
      throw new Error('도보 경로를 찾지 못했습니다.');
    }
    return {
      dist: data.distance / 1000,
      duration: data.duration / 60,
      path: data.points,
      walkGuides: Array.isArray(data.guides) ? data.guides : []
    };
  } catch (error) {
    notifyFallback(`도보 경로를 가져오지 못해 직선거리로 추정합니다. (${error.message})`, options.silent);
    return straightLineSegment(from, to, 'walk');
  }
}

async function getTransitSegment(from, to, options = {}) {
  try {
    const response = await fetch(`/api/transit?${routeQuery(from, to)}`);
    if (!response.ok) throw new Error(await readApiError(response));
    const data = await response.json();
    if (!Array.isArray(data.routes) || !data.routes.length) {
      // 너무 가깝거나 노선이 없으면 걸어서 가는 경로로 대체
      const walk = await getWalkSegment(from, to, options);
      return { ...walk, transitWalkOnly: true, transitStatus: data.status };
    }
    return buildTransitSegment({
      routes: data.routes,
      selected: 0,
      basis: data.basis,
      searchedAt: data.searchedAt,
      landingUrl: data.landingUrl
    });
  } catch (error) {
    notifyFallback(`대중교통 경로를 가져오지 못해 추정치로 표시합니다. (${error.message})`, options.silent);
    return straightLineSegment(from, to, 'transit');
  }
}

function buildTransitSegment(transit) {
  const route = transit.routes[transit.selected];
  return {
    dist: route.totalDistance / 1000,
    duration: route.totalTime / 60,
    transit
  };
}

function selectTransitRoute(segIndex, routeIndex) {
  const segment = resultViewSegments[segIndex];
  if (!segment || !segment.transit || !segment.transit.routes[routeIndex]) return;
  const updated = buildTransitSegment({ ...segment.transit, selected: routeIndex });
  Object.assign(segment, updated, { mode: 'transit' }); // 같은 객체를 고쳐서 전체·날짜별 보기에 함께 반영
  if (modeCompare.totals) modeCompare.totals.transit = sumSegmentMinutes(routeSegments);
  renderCurrentView({ keepView: true });
}

// ─── MODE COMPARISON (추천 배지) ─────────────────────────────
let modeCompare = { signature: '', totals: null, estimated: {}, pending: false };
let modeCompareToken = 0;

function sumSegmentMinutes(segments) {
  return segments.reduce((sum, s) => sum + (s.duration || 0), 0);
}

function orderSignature(ordered) {
  return ordered.map(p => `${p.lat.toFixed(5)},${p.lng.toFixed(5)}`).join('|');
}

async function computeModeComparison(ordered, currentSegments) {
  const signature = orderSignature(ordered);
  const token = ++modeCompareToken;
  if (modeCompare.signature !== signature) {
    modeCompare = { signature, totals: {}, estimated: {}, pending: true };
  }
  modeCompare.totals[currentMode] = sumSegmentMinutes(currentSegments);
  modeCompare.estimated[currentMode] = currentSegments.some(s => s.estimated);
  modeCompare.pending = true;
  renderModeCompare();

  for (const mode of ['car', 'transit', 'walk']) {
    if (mode === currentMode && modeCompare.totals[mode] != null) continue;
    const segments = [];
    for (let i = 0; i < ordered.length - 1; i++) {
      segments.push(await getSegment(ordered[i], ordered[i + 1], mode, { silent: true }));
      if (token !== modeCompareToken) return; // 다른 경로로 바뀌면 중단
    }
    modeCompare.totals[mode] = sumSegmentMinutes(segments);
    modeCompare.estimated[mode] = segments.some(s => s.estimated);
    renderModeCompare();
  }
  modeCompare.pending = false;
  renderModeCompare();
}

function renderModeCompare() {
  const box = document.getElementById('mode-compare');
  if (!box || !modeCompare.totals) return;
  const totals = modeCompare.totals;
  const modes = ['car', 'transit', 'walk'];
  const known = modes.filter(m => totals[m] != null);
  // 추정치(직선거리 계산)는 '가장 빠름' 후보에서 제외
  const comparable = known.filter(m => !modeCompare.estimated[m]);
  const best = !modeCompare.pending && comparable.length
    ? comparable.reduce((a, b) => (totals[a] <= totals[b] ? a : b))
    : null;

  const chips = modes.map(mode => {
    const value = totals[mode];
    const label = value == null ? '계산 중' : `${modeCompare.estimated[mode] ? '약 ' : ''}${formatTime(value)}`;
    const classes = ['mode-chip'];
    if (mode === currentMode) classes.push('current');
    if (mode === best) classes.push('best');
    return `<button type="button" class="${classes.join(' ')}" onclick="setMode('${mode}')">
      <span class="mode-chip-name">${MODE_LABEL[mode]}</span>
      <span class="mode-chip-time">${label}</span>
    </button>`;
  }).join('');

  const headline = best
    ? `<div class="mode-best">이 여행은 <b>${MODE_LABEL[best]}</b>가 가장 빨라요</div>`
    : `<div class="mode-best muted">이동수단별 소요시간 비교 중...</div>`;
  box.innerHTML = headline + `<div class="mode-chips">${chips}</div>`;
}

// ─── TRANSIT DISPLAY HELPERS ─────────────────────────────────
const SUBWAY_LINE_COLORS = {
  '1호선': '#0052A4', '2호선': '#00A84D', '3호선': '#EF7C1C', '4호선': '#00A5DE',
  '5호선': '#996CAC', '6호선': '#CD7C2F', '7호선': '#747F00', '8호선': '#E6186C',
  '9호선': '#BDB092', '수인분당선': '#F5A200', '분당선': '#F5A200', '신분당선': '#D4003B',
  '경의중앙선': '#77C4A3', '공항철도': '#0090D2', '경춘선': '#0C8E72', '서해선': '#81A914',
  '우이신설선': '#B0CE18', '신림선': '#6789CA', '김포골드라인': '#AD8605', '에버라인': '#56AD2D',
  '의정부경전철': '#FDA600', '인천1호선': '#7CA8D5', '인천2호선': '#ED8B00', 'GTX-A': '#9A6292',
  '경강선': '#0054A6', '부산1호선': '#F06A00', '부산2호선': '#81BF48', '부산3호선': '#BB8C00',
  '부산4호선': '#217DCB', '대구1호선': '#D93F5C', '대구2호선': '#00AA80', '대구3호선': '#FFB100',
  '광주1호선': '#009088', '대전1호선': '#007448'
};
const BUS_TYPE_COLORS = {
  '간선': '#0068B7', '지선': '#53B332', '광역': '#E60012', '순환': '#F2B70A',
  '마을': '#53B332', '공항': '#0090D2', '직행': '#E60012', '좌석': '#0068B7', '급행': '#E60012'
};
const WALK_COLOR = '#94A3B8';

function transitStepColor(step) {
  if (!step) return WALK_COLOR;
  if (step.type === 'WALKING') return WALK_COLOR;
  const line = (step.lines && step.lines[0]) || {};
  if (line.color && /^#[0-9a-f]{6}$/i.test(line.color)) return line.color; // 구글이 알려 준 실제 노선색
  if (step.type === 'SUBWAY') {
    const name = String(line.name || '').replace(/\s/g, '');
    const match = Object.keys(SUBWAY_LINE_COLORS).find(key => name.includes(key));
    return match ? SUBWAY_LINE_COLORS[match] : '#4B5563';
  }
  const busType = String(line.type || '');
  const match = Object.keys(BUS_TYPE_COLORS).find(key => busType.includes(key));
  return match ? BUS_TYPE_COLORS[match] : '#0068B7';
}

function formatFare(fare) {
  if (!fare) return '';
  if (fare.text) return fare.text;
  if (fare.currency && Number.isFinite(fare.value)) {
    try {
      return new Intl.NumberFormat('ko-KR', { style: 'currency', currency: fare.currency }).format(fare.value);
    } catch (e) {
      return `${fare.value} ${fare.currency}`;
    }
  }
  if (Number.isFinite(fare.value)) return `${fare.value.toLocaleString()}원`;
  if (Number.isFinite(fare.min) && Number.isFinite(fare.max)) {
    return `${fare.min.toLocaleString()}~${fare.max.toLocaleString()}원`;
  }
  return '';
}

function formatSeconds(seconds) {
  return formatTime(Math.max(1, Math.round(seconds / 60)));
}

function transitRouteLabel(route) {
  const rides = route.steps.filter(s => s.type !== 'WALKING');
  return rides.map(s => (s.lines[0] ? s.lines[0].name : (s.type === 'SUBWAY' ? '지하철' : '버스'))).join(' → ');
}

function renderTransitDetail(segment, segIndex) {
  const { routes, selected } = segment.transit;
  const route = routes[selected];
  const fastest = routes.reduce((best, r, i) => (r.totalTime < routes[best].totalTime ? i : best), 0);
  const totalSec = Math.max(route.totalTime, 1);

  const bar = [];
  if (route.accessTime > 0) bar.push({ color: WALK_COLOR, sec: route.accessTime });
  route.steps.forEach(step => bar.push({ color: transitStepColor(step), sec: step.time }));
  const barHtml = bar.map(b => `<span style="flex:${Math.max(b.sec, totalSec * 0.04)};background:${b.color}"></span>`).join('');

  const rows = [];
  if (route.accessTime > 0) {
    rows.push(`<div class="transit-row walk">
      <span class="transit-badge" style="background:${WALK_COLOR}">도보</span>
      <span class="transit-row-text">걷기·대기 약 ${formatSeconds(route.accessTime)}${route.accessDistance ? ` (${formatGuideDistance(route.accessDistance)})` : ''}</span>
    </div>`);
  }
  route.steps.forEach(step => {
    const color = transitStepColor(step);
    if (step.type === 'WALKING') {
      rows.push(`<div class="transit-row walk">
        <span class="transit-badge" style="background:${WALK_COLOR}">도보</span>
        <span class="transit-row-text">${escapeHTML(step.guidance || '환승 도보')} · ${formatSeconds(step.time)}${step.distance ? ` (${formatGuideDistance(step.distance)})` : ''}</span>
      </div>`);
      return;
    }
    const kind = step.type === 'SUBWAY' ? '지하철' : '버스';
    const main = step.lines[0] ? step.lines[0].name : kind;
    const others = step.lines.slice(1).map(l => l.name);
    const boardStop = step.stops[0] || '';
    const alightStop = step.stops[step.stops.length - 1] || '';
    const stopCount = step.stopCount
      ? ` · ${step.stopCount}개 정거장`
      : step.stops.length > 2 ? ` · ${step.stops.length - 1}개 정거장` : '';
    const departure = step.departureText ? `${escapeHTML(step.departureText)} 출발 · ` : '';
    rows.push(`<div class="transit-row">
      <span class="transit-badge" style="background:${color}">${escapeHTML(main)}</span>
      <span class="transit-row-text">
        <b>${escapeHTML(boardStop)}</b> 승차 → <b>${escapeHTML(alightStop)}</b> 하차
        <span class="transit-row-sub">${departure}${escapeHTML((step.lines[0] && step.lines[0].type) || kind)} ${formatSeconds(step.time)} · ${formatGuideDistance(step.distance)}${stopCount}${others.length ? ` · 같은 구간: ${escapeHTML(others.join(', '))}` : ''}</span>
      </span>
    </div>`);
  });

  const alts = routes.map((r, i) => `<button type="button" class="transit-alt${i === selected ? ' active' : ''}"
      onclick="event.stopPropagation(); selectTransitRoute(${segIndex}, ${i})">
      ${i === fastest ? '<span class="alt-best">최단</span>' : ''}
      ${escapeHTML(transitRouteLabel(r) || (r.type === 'SUBWAY' ? '지하철' : '버스'))} · ${formatSeconds(r.totalTime)}
    </button>`).join('');

  return `<div class="transit-detail">
    <div class="transit-summary">
      ${selected === fastest ? '<span class="transit-recommend">추천 · 가장 빠름</span>' : ''}
      <span>${formatSeconds(route.totalTime)}</span>
      <span>환승 ${route.transfers}회</span>
      ${formatFare(route.fare) ? `<span>${formatFare(route.fare)}</span>` : ''}
    </div>
    <div class="transit-bar">${barHtml}</div>
    ${rows.join('')}
    ${routes.length > 1 ? `<div class="transit-alts">${alts}</div>` : ''}
  </div>`;
}

function renderWalkDetail(segment) {
  const guides = (segment.walkGuides || []).filter(g => g && g.text);
  if (!guides.length) return '';
  const shown = guides.slice(0, 5);
  return `<div class="guide-list">
    ${shown.map(g => `<div class="guide-item"><span class="guide-distance">${formatGuideDistance(g.distance)}</span><span>${escapeHTML(g.text)}</span></div>`).join('')}
    ${guides.length > shown.length ? `<div class="guide-item muted">외 ${guides.length - shown.length}개 안내</div>` : ''}
  </div>`;
}

// ─── DIRECTIONS API (자동차, 네이버) ─────────────────────────
function getDirections(from, to, mode = 'car', options = {}) {
  const option = 'trafast';
  return fetch(`/api/directions?start=${from.lng},${from.lat}&goal=${to.lng},${to.lat}&option=${option}`)
    .then(response => {
      if (!response.ok) throw new Error('directions failed');
      return response.json();
    })
    .then(data => {
      const dist = data.distance ? data.distance / 1000 : haversine(from, to);
      const duration = data.duration ? data.duration / 1000 / 60 : (dist / MODE_SPEED.car) * 60;
      return {
        dist,
        duration,
        path: Array.isArray(data.path) ? data.path : null,
        guide: Array.isArray(data.guide) ? data.guide : [],
        section: Array.isArray(data.section) ? data.section : []
      };
    })
    .catch(() => {
      notifyFallback('도로 경로를 가져오지 못해 직선 경로로 표시합니다.', options.silent);
      return straightLineSegment(from, to, 'car');
    });
}

// ─── MAIN OPTIMIZE ───────────────────────────────────────────
let routeRequestId = 0;

async function optimizeRoute(skipAirportPrompt = false) {
  let vals = places.map(p => {
    const el = document.querySelector(`input[data-id="${p.id}"]`);
    return el ? el.value.trim() : p.value.trim();
  });
  vals.forEach((value, idx) => updatePlace(places[idx].id, value));

  if (removeEmptyMidPlaces()) {
    vals = places.map(p => p.value.trim());
  }
  if (roundTrip && places.length >= 2) {
    copyStartToEnd();
    vals[vals.length - 1] = vals[0];
  }

  if (vals.some(v => !v)) return showToast('모든 장소를 입력해주세요.');
  if (vals.length < 2) return showToast('숙소와 도착지를 입력해주세요.');

  const routeSignature = `${currentMode}|${vals.join('|')}`;
  if (routeSignature === lastRouteSignature && polylines.length) {
    if (ensureEditableMidSlot()) renderPlaceList();
    return;
  }
  lastRouteSignature = routeSignature;
  // 계산 도중 새 요청(탭 변경, 새 경로)이 오면, 늦게 끝난 예전 계산은 화면에 그리지 않는다
  const requestId = ++routeRequestId;

  setLoading(true, '장소 위치 확인 중...');
  document.getElementById('search-btn').disabled = true;

  try {
    // 1. Resolve every input to a concrete place before routing
    const coords = await Promise.all(places.map((p, i) => ensurePlaceResolved(p, vals[i])));
    if (requestId !== routeRequestId) return;
    const countryCrossings = findCountryCrossings(coords);

    if (!skipAirportPrompt && countryCrossings.length) {
      setLoading(false);
      const shouldAddAirports = await askAirportInsertion();
      if (shouldAddAirports) {
        setLoading(true, '가까운 공항을 찾는 중...');
        await insertAirportsForCrossings(countryCrossings);
        lastRouteSignature = '';
        await optimizeRoute(true);
        return;
      }
      setLoading(true, '최적 경로 계산 중...');
    }

    // 2. 방문 순서 최적화 (출발/도착 고정, 경유지만 재배열)
    setLoading(true, '최적 순서 계산 중...');
    const manual = manualOrderFor(coords);
    const order = manual || optimizeOrder(coords);
    const ordered = order.map(i => ({ ...coords[i], originalName: vals[i] }));

    // 3. 구간별 실제 경로 (자동차: 네이버, 대중교통·도보: 카카오)
    setLoading(true, `${MODE_LABEL[currentMode]} 경로 계산 중...`);
    routeFallbackNotified = false;
    const mode = currentMode;
    const segments = await Promise.all(
      ordered.slice(0, -1).map((place, i) => getSegment(place, ordered[i + 1], mode))
    );
    if (mode !== currentMode || requestId !== routeRequestId) return; // 계산 중 탭이 바뀌었거나 새 요청이 들어온 경우

    // 4. Render
    routeOrderedPlaces = ordered;
    routeSegments = segments;
    if (!manual) optimalTotalMinutes = sumSegmentMinutes(segments);
    await rebuildDayPlan();
    if (requestId !== routeRequestId) return;
    revealNextResult = true;
    renderCurrentView();
    updateShareHash();
    recordCurrentTrip();

    // 5. 다른 이동수단 소요시간도 백그라운드로 계산해서 추천 배지 표시
    computeModeComparison(ordered, segments);

  } catch (e) {
    if (requestId === routeRequestId) showToast(e.message || '경로 탐색에 실패했습니다.');
  } finally {
    if (requestId === routeRequestId) {
      setLoading(false);
      document.getElementById('search-btn').disabled = false;
    }
    if (document.getElementById('start-screen')?.classList.contains('hidden')) {
      if (ensureEditableMidSlot()) renderPlaceList();
    }
  }
}

function canRecalculateRoute() {
  const activePlaces = places.filter((p, index) => {
    const isEndpoint = index === 0 || index === places.length - 1;
    const input = document.querySelector(`input[data-id="${p.id}"]`);
    const value = input ? input.value.trim() : p.value.trim();
    return isEndpoint || value.length > 0;
  });

  return activePlaces.length >= 2 && activePlaces.every(p => {
    const input = document.querySelector(`input[data-id="${p.id}"]`);
    const value = input ? input.value.trim() : p.value.trim();
    return value.length >= 2;
  });
}

function findCountryCrossings(coords) {
  const crossings = [];
  for (let i = 0; i < coords.length - 1; i++) {
    const fromCountry = String(coords[i].countryCode || '').toLowerCase();
    const toCountry = String(coords[i + 1].countryCode || '').toLowerCase();
    if (fromCountry && toCountry && fromCountry !== toCountry) {
      crossings.push({ index: i, from: coords[i], to: coords[i + 1] });
    }
  }
  return crossings;
}

async function fetchNearbyAirport(coord) {
  const query = new URLSearchParams({ lat: coord.lat, lng: coord.lng });
  const response = await fetch(`/api/nearby-airport?${query.toString()}`);
  if (!response.ok) throw new Error('가까운 공항을 찾지 못했습니다.');
  const data = await response.json();
  if (!data.airport) throw new Error('가까운 공항을 찾지 못했습니다.');
  return localItemToPlace(data.airport, '공항');
}

function airportPlaceFromResult(airport) {
  return {
    id: idCounter++,
    value: airport.title,
    type: 'mid',
    lat: airport.lat,
    lng: airport.lng,
    addr: airport.address || '',
    name: airport.title,
    countryCode: airport.countryCode || '',
    placeId: airport.placeId || '',
    isAirport: true
  };
}

async function insertAirportsForCrossings(crossings) {
  const additions = new Map();

  for (const crossing of crossings) {
    const [departureAirport, arrivalAirport] = await Promise.all([
      fetchNearbyAirport(crossing.from),
      fetchNearbyAirport(crossing.to)
    ]);
    additions.set(crossing.index, [
      airportPlaceFromResult(departureAirport),
      airportPlaceFromResult(arrivalAirport)
    ]);
  }

  const nextPlaces = [];
  places.forEach((place, index) => {
    nextPlaces.push(place);
    if (additions.has(index)) {
      nextPlaces.push(...additions.get(index));
    }
  });

  places = nextPlaces;
  renderPlaceList();
  rerenderPlaceMarkers();
}

async function ensurePlaceResolved(place, query) {
  if (Number.isFinite(place.lat) && Number.isFinite(place.lng)) {
    return {
      lat: place.lat,
      lng: place.lng,
      name: place.name || query,
      addr: place.addr || '',
      countryCode: place.countryCode || '',
      placeId: place.placeId || ''
    };
  }

  const items = await searchLocalPlaces(query);
  const first = items[0];
  if (!first) throw new Error(`"${query}" 위치를 찾을 수 없습니다.`);

  const resolved = localItemToPlace(first, query);
  if (!Number.isFinite(resolved.lat) || !Number.isFinite(resolved.lng)) {
    throw new Error(`"${query}" 위치 좌표를 찾을 수 없습니다.`);
  }

  setPlaceLocation(place.id, resolved);
  const input = document.querySelector(`input[data-id="${place.id}"]`);
  if (input) input.value = resolved.value;

  return {
    lat: resolved.lat,
    lng: resolved.lng,
    name: resolved.title,
    addr: resolved.address,
    countryCode: resolved.countryCode || '',
    placeId: resolved.placeId || ''
  };
}

// ─── RENDER RESULT LIST ──────────────────────────────────────
function renderResult(ordered, segments, view = {}) {
  resultViewPlaces = ordered;
  resultViewSegments = segments;
  const dayIndex = view.dayIndex || 0; // 0 = 전체 보기
  const draggable = !dayIndex && ordered.length > 3;
  const container = document.getElementById('route-result');
  let totalDist = 0, totalMin = 0;
  const countedSegments = !dayIndex && dayPlan ? dayPlan.days.flatMap(d => d.segments) : segments;
  countedSegments.forEach(s => { totalDist += s.dist; totalMin += s.duration; });

  const transitSeg = segments.find(s => s.transit);
  const hasKakaoTransit = segments.some(s => s.transit && s.transit.provider !== 'google');
  const hasGoogleTransit = segments.some(s => s.transit && s.transit.provider === 'google');
  const notes = [];
  if (currentMode === 'transit' && hasKakaoTransit) notes.push('국내 구간은 실시간 시간표가 아닌 <b>평균 소요시간</b> 기준이에요. 심야버스는 낮 시간에 제외돼요.');
  if (currentMode === 'transit' && hasGoogleTransit) notes.push('해외 구간은 구글의 <b>지금 출발 시간표</b> 기준이에요.');
  if (segments.some(s => s.noRoute)) notes.push('바다를 건너는 등 육로 경로가 없는 구간은 직선거리로만 표시했어요.');
  if (currentMode === 'transit' && segments.some(s => s.transitUnavailable)) notes.push('일본처럼 구글이 대중교통 경로를 제공하지 않는 지역은 시간을 추정했어요. 각 구간의 링크로 구글 지도에서 실제 노선을 볼 수 있어요.');
  const basisNote = notes.length
    ? `<div class="result-note">${notes.join('<br>')}${transitSeg && transitSeg.transit.searchedAt ? ` (조회 ${escapeHTML(transitSeg.transit.searchedAt)})` : ''}</div>`
    : '';

  const timeline = view.day
    ? computeTimeline(ordered, segments, { endStay: view.day.endStay })
    : (dayPlan ? planTimeline() : computeTimeline(ordered, segments));
  const navUrl = fullRouteNavigationUrl(ordered);
  const navKakao = navUrl.startsWith('https://map.kakao.com');
  const navLabel = navKakao ? '카카오맵으로 길안내' : '구글 지도로 길안내';
  const titleText = dayIndex
    ? `${dayIndex}일차 일정`
    : `${MODE_LABEL[currentMode]} 기준 ${manualOrderKeys ? '직접 정한 순서' : '최적 순서'}`;
  let html = `<div class="result-header">
    ${dayTabsHtml()}
    <div class="result-title-row">
      <div class="result-title">${titleText}</div>
      ${navUrl ? `<a class="nav-btn" href="${escapeAttr(navUrl)}" target="_blank" rel="noopener" title="${navKakao ? '카카오맵' : '구글 지도'} 앱/웹에서 이 경로로 길안내">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M3 11l18-8-8 18-2-8z"/></svg>${navLabel}</a>` : ''}
    </div>
    ${dayIndex ? '' : '<div class="mode-compare" id="mode-compare"></div>'}
    ${!dayIndex && manualOrderKeys ? manualOrderNoteHtml(segments) : ''}
    <div class="trip-clock">
      <label for="trip-start-time">${dayIndex ? '이날 출발' : '출발 시각'}</label>
      <input id="trip-start-time" type="time" value="${escapeAttr(tripStartTime)}" onchange="setTripStartTime(this.value)">
      <label for="trip-days" class="trip-days-label">여행 일수</label>
      <select id="trip-days" onchange="setTripDays(this.value)">${tripDayOptionsHtml(ordered)}</select>
      <span class="trip-clock-end">${!dayIndex && dayPlan ? `마지막 날 끝 <b>${formatClock(timeline.endAt)}</b>` : `${dayIndex ? '이날 끝' : '일정 끝'} <b>${formatClock(timeline.endAt)}</b>`}</span>
    </div>
    ${!dayIndex && dayPlan ? daySummaryHtml() : ''}
    ${!dayIndex ? similarCourseSlotHtml() : ''}
    ${basisNote}
  </div><div class="route-steps">`;

  ordered.forEach((p, i) => {
    const isStart = i === 0;
    const isEnd = i === ordered.length - 1;
    const pinColor = isStart ? '#0E9F6E' : isEnd ? '#E02424' : PIN_COLORS[i % PIN_COLORS.length];
    const pinLabel = isStart ? 'S' : isEnd ? 'E' : i;

    const canDrag = draggable && !isStart && !isEnd;
    html += `<div class="step-item${canDrag ? ' is-draggable' : ''}" data-order="${i}" data-key="${escapeAttr(placeStayKey(p))}#${isEnd ? 'end' : 'n'}" onclick="focusPin(${i})">
      ${canDrag ? `<button type="button" class="drag-handle" aria-label="${escapeAttr(p.originalName || '')} 순서 바꾸기 (끌거나 위·아래 화살표)"
        onpointerdown="startStepDrag(event, ${i})" onkeydown="handleStepDragKey(event, ${i})" onclick="event.stopPropagation()">
        <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="9" cy="6" r="1.6"/><circle cx="15" cy="6" r="1.6"/><circle cx="9" cy="12" r="1.6"/><circle cx="15" cy="12" r="1.6"/><circle cx="9" cy="18" r="1.6"/><circle cx="15" cy="18" r="1.6"/></svg>
      </button>` : ''}
      <div class="step-left">
        <div class="step-pin" style="background:${pinColor}">${pinLabel}</div>
        ${i < ordered.length - 1 ? `<div class="step-line${currentMode !== 'car' ? ' dashed' : ''}"></div>` : ''}
      </div>
      <div class="step-card">
        <div class="step-name">${escapeHTML(p.originalName || '')}${isEnd && (roundTrip || p.returnToHotel) ? ' <span class="return-tag">숙소 복귀</span>' : ''}</div>
        <div class="step-sub">${escapeHTML(p.addr || '')}</div>
        ${stepTimeHtml(i, ordered, timeline)}
      </div>
    </div>`;

    const dayBreak = timeline.dayBreaks.get(i);
    if (dayBreak) {
      html += `<div class="day-break" style="--day-color:${dayColor(dayBreak.next)}">
        <span>${dayBreak.next}일차 끝 · 숙소 복귀 ${formatClock(dayBreak.endAt)}</span>
        <button type="button" onclick="showDay(${dayBreak.next + 1})">${dayBreak.next + 1}일차 ${formatClock(dayBreak.nextStart)} 숙소에서 출발</button>
      </div>`;
      return; // 날이 바뀌면 다음 장소로 바로 가지 않고 숙소로 돌아갔다가 다음 날 숙소에서 출발한다
    }

    if (i < segments.length) {
      const s = segments[i];
      const transportIcon = getSegmentTransportIcon(s, p, ordered[i + 1]);
      const notes = [];
      if (s.transitUnavailable) notes.push('대중교통 정보 없음 · 직선거리 추정');
      else if (s.estimated) notes.push(s.noRoute ? '육로 경로 없음' : s.tooFar ? '너무 멀어 직선거리 추정' : '직선거리 추정');
      if (s.provider === 'google') notes.push('구글');
      if (s.transitWalkOnly) notes.push('가까워서 도보 추천');
      html += `<div class="seg-info">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          ${transportIcon}
        </svg>
        ${s.estimated ? '약 ' : ''}${formatTime(s.duration)} · ${formatDist(s.dist)}
        ${notes.length ? `<span class="seg-note">${notes.join(' · ')}</span>` : ''}
        <a class="seg-nav" href="${escapeAttr(segmentNavigationUrl(p, ordered[i + 1], currentMode))}" target="_blank" rel="noopener"
          onclick="event.stopPropagation()" title="${isDomesticSegment(p, ordered[i + 1]) ? '이 구간을 카카오맵에서 길안내' : '이 구간을 구글 지도에서 길안내'}">길안내</a>
      </div>`;
      if (s.transitUnavailable) {
        html += `<div class="transit-detail transit-missing">
          <p>이 지역은 구글이 대중교통 경로를 개발자용으로 제공하지 않아서 시간을 직선거리로 추정했어요.</p>
          <a class="course-btn gmaps-link" href="${escapeAttr(s.googleMapsUrl)}" target="_blank" rel="noopener">구글 지도에서 대중교통 경로 보기</a>
        </div>`;
      }
      if (s.transit) html += renderTransitDetail(s, i);
      else if (s.walkGuides && (currentMode === 'walk' || s.transitWalkOnly)) html += renderWalkDetail(s);
    }
  });

  html += '</div>';
  container.innerHTML = html;

  const summaryEl = document.getElementById('summary');
  if (summaryEl.style.display !== 'grid') {
    summaryEl.style.display = 'grid';
    if (!prefersReducedMotion()) {
      [...summaryEl.children].forEach((card, k) => card.animate(
        [{ opacity: 0, transform: 'translateY(10px)' }, { opacity: 1, transform: 'none' }],
        { duration: 420, delay: 120 + k * 70, easing: 'cubic-bezier(.2,.8,.2,1)', fill: 'backwards' }));
    }
  }
  animateValue(document.getElementById('total-dist'), totalDist, formatDistFull);
  animateValue(document.getElementById('total-time'), totalMin, formatTimeFull);
  const tripTotal = document.getElementById('total-trip');
  if (tripTotal) animateValue(tripTotal, timeline.totalMinutes ?? (timeline.endAt - timeline.startAt), formatTimeFull);
  renderModeCompare();
  if (!dayIndex) updateSimilarCourse(ordered);
  if (revealNextResult) {
    revealNextResult = false;
    revealResultList();
  } else if (revealSoftNext) {
    revealSoftNext = false;
    revealResultList(true);
  }
}

function getSegmentTransportIcon(segment, from, to) {
  if (currentMode === 'car') {
    return '<path d="M5 11l1.5-4h11L19 11"/><rect x="3" y="11" width="18" height="7" rx="2"/><circle cx="7" cy="18" r="1.5"/><circle cx="17" cy="18" r="1.5"/>';
  }

  if (currentMode === 'walk' || segment?.transitWalkOnly) {
    return '<circle cx="12" cy="4" r="1.5"/><path d="M9 8l1 4-3 9M15 8l-1 4 3 9M9 12h6"/>';
  }
  if (segment?.transit) {
    const route = segment.transit.routes[segment.transit.selected];
    if (route && route.type === 'SUBWAY') {
      return '<rect x="5" y="3" width="14" height="15" rx="3"/><path d="M8 7h8M8 11h8M9 18l-2 3M15 18l2 3"/><circle cx="9" cy="15" r="1"/><circle cx="15" cy="15" r="1"/>';
    }
    return '<rect x="4" y="4" width="16" height="14" rx="2"/><path d="M7 4v14M17 4v14M7 9h10"/><circle cx="8" cy="15" r="1"/><circle cx="16" cy="15" r="1"/><path d="M8 18l-2 3M16 18l2 3"/>';
  }

  const fromCountry = String(from?.countryCode || '').toLowerCase();
  const toCountry = String(to?.countryCode || '').toLowerCase();
  if (fromCountry && toCountry && fromCountry !== toCountry) {
    return '<path d="M2 16l20-8-8 8 6 4-3 1-7-3-4 4-2-1 3-5z"/>';
  }

  if ((segment?.dist || 0) >= 45) {
    return '<rect x="5" y="3" width="14" height="15" rx="3"/><path d="M8 7h8M8 11h8M9 18l-2 3M15 18l2 3"/><circle cx="9" cy="15" r="1"/><circle cx="15" cy="15" r="1"/>';
  }

  return '<rect x="4" y="4" width="16" height="14" rx="2"/><path d="M7 4v14M17 4v14M7 9h10"/><circle cx="8" cy="15" r="1"/><circle cx="16" cy="15" r="1"/><path d="M8 18l-2 3M16 18l2 3"/>';
}

// ─── RENDER MAP ──────────────────────────────────────────────
function renderMap(ordered, segments, renderOptions = {}) {
  // Clear
  clearPlaceMarkers();
  markers.forEach(m => m.setMap(null));
  polylines.forEach(p => p.setMap(null));
  allInfoWindows.forEach(iw => iw.close());
  markers = []; polylines = []; allInfoWindows = [];
  if (!renderOptions.keepState) routeOrderedPlaces = ordered;
  mapViewPlaces = ordered;
  routeBounds = null;
  if (!hasMap()) return; // 지도 키가 없으면 목록만 보여준다

  const bounds = new google.maps.LatLngBounds();

  const ROUTE_COLORS = [
    '#2563EB',
    '#DC2626',
    '#059669',
    '#D97706',
    '#7C3AED',
    '#0891B2',
    '#DB2777',
    '#65A30D',
  ];

  // 구글 좌표(LatLng)는 .lat() / .lng() 로 읽는다 (네이버의 .x / .y 와 다름)
  function offsetPath(path, offsetAmount = 0.00008) {
    return path.map(point => new google.maps.LatLng(
      point.lat() + offsetAmount,
      point.lng() + offsetAmount
    ));
  }

  function smoothRoutePath(path) {
    if (!Array.isArray(path) || path.length < 3) return path;

    const smoothed = [path[0]];
    const steps = 12;

    for (let i = 1; i < path.length - 1; i++) {
      const prev = path[i - 1];
      const current = path[i];
      const next = path[i + 1];
      const prevVector = { lng: prev.lng() - current.lng(), lat: prev.lat() - current.lat() };
      const nextVector = { lng: next.lng() - current.lng(), lat: next.lat() - current.lat() };
      const prevLength = Math.hypot(prevVector.lng, prevVector.lat);
      const nextLength = Math.hypot(nextVector.lng, nextVector.lat);

      if (prevLength < 0.00001 || nextLength < 0.00001) {
        smoothed.push(current);
        continue;
      }

      const prevUnit = { lng: prevVector.lng / prevLength, lat: prevVector.lat / prevLength };
      const nextUnit = { lng: nextVector.lng / nextLength, lat: nextVector.lat / nextLength };
      const straightness = (prevUnit.lng * nextUnit.lng) + (prevUnit.lat * nextUnit.lat);

      if (straightness < -0.985) {
        smoothed.push(current);
        continue;
      }

      const cornerSize = Math.min(prevLength, nextLength, 0.0012) * 0.45;
      const start = {
        lng: current.lng() + prevUnit.lng * cornerSize,
        lat: current.lat() + prevUnit.lat * cornerSize
      };
      const end = {
        lng: current.lng() + nextUnit.lng * cornerSize,
        lat: current.lat() + nextUnit.lat * cornerSize
      };

      smoothed.push(new google.maps.LatLng(start.lat, start.lng));
      for (let step = 1; step <= steps; step++) {
        const t = step / steps;
        const oneMinusT = 1 - t;
        const lng = oneMinusT * oneMinusT * start.lng
          + 2 * oneMinusT * t * current.lng()
          + t * t * end.lng;
        const lat = oneMinusT * oneMinusT * start.lat
          + 2 * oneMinusT * t * current.lat()
          + t * t * end.lat;
        smoothed.push(new google.maps.LatLng(lat, lng));
      }
    }

    smoothed.push(path[path.length - 1]);
    return softenPath(smoothed, 2);
  }

  function softenPath(path, passes = 1) {
    let result = path;

    for (let pass = 0; pass < passes; pass++) {
      if (result.length < 3) return result;
      const next = [result[0]];

      for (let i = 0; i < result.length - 1; i++) {
        const current = result[i];
        const following = result[i + 1];
        const q = {
          lng: current.lng() * 0.75 + following.lng() * 0.25,
          lat: current.lat() * 0.75 + following.lat() * 0.25
        };
        const r = {
          lng: current.lng() * 0.25 + following.lng() * 0.75,
          lat: current.lat() * 0.25 + following.lat() * 0.75
        };
        next.push(new google.maps.LatLng(q.lat, q.lng));
        next.push(new google.maps.LatLng(r.lat, r.lng));
      }

      next.push(result[result.length - 1]);
      result = next;
    }

    return result;
  }

  function addPolyline(path, options) {
    if (!path || path.length < 2) return;
    path.forEach(point => bounds.extend(point));
    const line = createMapPolyline({ map, path, strokeOpacity: 0.9, ...options });
    line.__fullPath = path;
    polylines.push(line);
  }

  function toLatLngs(points) {
    return (points || [])
      .filter(pt => Array.isArray(pt) && pt.length >= 2)
      .map(([lng, lat]) => new google.maps.LatLng(lat, lng));
  }

  // 대중교통: 구간(버스/지하철/도보)별 색으로 그리고, 응답에 없는 정류장까지 걷는 길은 회색 점선으로 연결
  function drawTransitSegment(seg, from, to, i) {
    const route = seg.transit.routes[seg.transit.selected];
    let cursor = new google.maps.LatLng(from.lat, from.lng);
    route.steps.forEach(step => {
      const path = toLatLngs(step.points);
      if (!path.length) return;
      addPolyline([cursor, path[0]], { strokeColor: WALK_COLOR, strokeWeight: 4, strokeStyle: 'shortdot', zIndex: 90 + i });
      const isWalk = step.type === 'WALKING';
      if (!isWalk) {
        // 흰 테두리를 먼저 깔아 노선색이 지도 위에서 잘 보이게
        addPolyline(path, { strokeColor: '#FFFFFF', strokeWeight: 9, strokeOpacity: 0.95, zIndex: 100 + i * 2 });
      }
      addPolyline(path, {
        strokeColor: transitStepColor(step),
        strokeWeight: isWalk ? 4 : 6,
        strokeStyle: isWalk ? 'shortdot' : 'solid',
        zIndex: 101 + i * 2
      });
      cursor = path[path.length - 1];
    });
    addPolyline([cursor, new google.maps.LatLng(to.lat, to.lng)], { strokeColor: WALK_COLOR, strokeWeight: 4, strokeStyle: 'shortdot', zIndex: 90 + i });
  }

  // Draw paths
  const segmentLineEnd = []; // 구간 i를 그린 마지막 선의 번호 (핀이 선이 닿을 때 떨어지도록)
  ordered.forEach((p, i) => {
    if (i > 0 && i - 1 < segments.length) segmentLineEnd[i - 1] = polylines.length - 1;
    if (i < segments.length) {
      const seg = segments[i];
      if (seg.transit) {
        drawTransitSegment(seg, p, ordered[i + 1], i);
        return;
      }
      if (seg.mode === 'walk' || seg.transitWalkOnly) {
        const walkPath = seg.path && seg.path.length
          ? [new google.maps.LatLng(p.lat, p.lng), ...toLatLngs(seg.path), new google.maps.LatLng(ordered[i + 1].lat, ordered[i + 1].lng)]
          : [new google.maps.LatLng(p.lat, p.lng), new google.maps.LatLng(ordered[i + 1].lat, ordered[i + 1].lng)];
        addPolyline(walkPath, {
          strokeColor: seg.transitWalkOnly ? WALK_COLOR : ROUTE_COLORS[i % ROUTE_COLORS.length],
          strokeWeight: 5,
          strokeStyle: seg.estimated ? 'shortdash' : 'shortdot',
          strokeLineCap: 'round',
          zIndex: 100 + i
        });
        return;
      }
      let path;
      if (seg.path && seg.path.length > 0) {
        path = seg.path.map(([lng, lat]) => new google.maps.LatLng(lat, lng));
      } else {
        path = [
          new google.maps.LatLng(p.lat, p.lng),
          new google.maps.LatLng(ordered[i+1].lat, ordered[i+1].lng)
        ];
      }
      const segmentColor = ROUTE_COLORS[i % ROUTE_COLORS.length];

      const adjustedPath = offsetPath(smoothRoutePath(path), i * 0.000015);
      adjustedPath.forEach(point => bounds.extend(point));

      const pl = createMapPolyline({
        map,
        path: adjustedPath,
        strokeColor: segmentColor,
        strokeWeight: currentMode === 'car' ? 5 : 4,
        strokeOpacity: 0.9,
        strokeStyle: currentMode === 'walk' ? 'shortdash' : 'solid',
        zIndex: 100 + i,
      });
      pl.__fullPath = adjustedPath;
      polylines.push(pl);
    }
  });

  // Draw markers
  ordered.forEach((p, i) => {
    const isStart = i === 0;
    const isEnd = i === ordered.length - 1;
    const color = isStart ? '#0E9F6E' : isEnd ? '#E02424' : PIN_COLORS[i % PIN_COLORS.length];
    const label = isStart ? 'S' : isEnd ? 'E' : String(i);

    const markerContent = `
  <div class="${renderOptions.keepView ? '' : 'hue-pin'}" style="--pin-delay:${Math.round(i * Math.min(260, 1500 / Math.max(1, ordered.length - 1)))}ms;
    position:relative;
    display:flex;
    flex-direction:column;
    align-items:center;
    cursor:pointer;
  ">
    <div style="
      background:${color};
      color:white;
      border-radius:50%;
      width:28px;
      height:28px;
      display:flex;
      align-items:center;
      justify-content:center;
      font-size:11px;
      font-weight:700;
      border:2px solid white;
      box-shadow:0 2px 6px rgba(0,0,0,0.25);
      font-family:'SUIT Variable','Noto Sans KR',sans-serif;
    ">
      ${label}
    </div>

    <div style="
      width:0;
      height:0;
      border-left:6px solid transparent;
      border-right:6px solid transparent;
      border-top:8px solid ${color};
      margin-top:-1px;
    "></div>
  </div>
`;

    const marker = createHtmlMarker({
      position: { lat: p.lat, lng: p.lng },
      html: markerContent,
      zIndex: 1000 - i
    });

    const infoWindow = new google.maps.InfoWindow({
      content: createMarkerBubbleContent(i, p),
      headerDisabled: true,
      pixelOffset: new google.maps.Size(0, -38)
    });

    marker.onClick(() => {
      allInfoWindows.forEach(iw => iw.close());
      if (currentOpenInfoWindow && currentOpenInfoWindow !== infoWindow) {
        currentOpenInfoWindow.close();
      }
      infoWindow.setContent(createMarkerBubbleContent(i, p));
      infoWindow.open({ anchor: marker.raw, map });
      currentOpenInfoWindow = infoWindow;
    });

    allInfoWindows.push(infoWindow);
    markers.push(marker);
    bounds.extend(new google.maps.LatLng(p.lat, p.lng));
  });

  routeBounds = bounds;
  if (!renderOptions.keepView || renderOptions.reveal) {
    if (!renderOptions.keepView) fitFullRoute();
    const pins = renderOptions.keepView ? [] : markers.map((m, i) => ({
      el: m.element?.querySelector('.hue-pin'),
      lineIndex: i === 0 ? -1 : segmentLineEnd[i - 1]
    }));
    animateRouteReveal(polylines, pins, { quick: !!renderOptions.keepView });
  }
}

function focusPin(idx) {
  if (hasMap() && markers[idx]) {
    map.setCenter(markers[idx].getPosition());
    map.setZoom(15);
  }
}

// ─── UTILS ───────────────────────────────────────────────────
function formatDist(km) {
  return km < 1 ? Math.round(km * 1000) + 'm' : km.toFixed(1) + 'km';
}
function formatDistFull(km) {
  return km < 1
    ? `${Math.round(km * 1000)}<span>m</span>`
    : `${km.toFixed(1)}<span>km</span>`;
}
function formatTime(min) {
  if (min < 60) return Math.round(min) + '분';
  return `${Math.floor(min/60)}시간 ${Math.round(min%60)}분`;
}
function buildRouteExportRows() {
  const days = dayPlan ? dayPlan.days : [{ places: routeOrderedPlaces, segments: routeSegments, endStay: false }];
  return days.flatMap((day, dayIdx) => buildDayExportRows(day, dayPlan ? dayIdx + 1 : 0));
}

function buildDayExportRows(day, dayNumber) {
  const list = day.places;
  const segs = day.segments;
  const timeline = computeTimeline(list, segs, { endStay: day.endStay });
  const plain = value => String(value).replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
  return list.map((place, idx) => {
    const segment = segs[idx];
    const last = idx === list.length - 1;
    const label = idx === 0 ? '숙소 출발' : last ? (day.endStay ? '숙박' : place.returnToHotel ? '숙소 복귀' : '도착') : idx;
    const row = {
      도착: idx === 0 ? '' : plain(formatClock(timeline.arrive[idx])),
      출발: last && !day.endStay ? '' : plain(formatClock(timeline.depart[idx])),
      '머무는 시간': idx === 0 || (last && !day.endStay) ? '' : stayLabel(getStayMinutes(place)),
      순번: dayNumber ? `${dayNumber}일차 ${label}` : label,
      장소명: place.originalName || place.name || place.value || '',
      주소: place.addr || '',
      별명: place.nickname || '',
      메모: place.memo || '',
      거리: segment ? formatDist(segment.dist) : '',
      소요시간: segment ? formatTime(segment.duration) : '',
      '이동 상세': segment ? describeSegmentForExport(segment) : ''
    };
    return dayNumber ? { 일차: `${dayNumber}일차`, ...row } : row;
  });
}

function describeSegmentForExport(segment) {
  if (segment.transit) {
    const route = segment.transit.routes[segment.transit.selected];
    const rides = route.steps.filter(s => s.type !== 'WALKING').map(s => {
      const line = s.lines[0] ? s.lines[0].name : (s.type === 'SUBWAY' ? '지하철' : '버스');
      return `${line}(${s.stops[0] || ''}→${s.stops[s.stops.length - 1] || ''})`;
    });
    return `${rides.join(' → ')} / 환승 ${route.transfers}회 / ${formatFare(route.fare)}`;
  }
  if (segment.transitWalkOnly) return '도보 (가까운 거리)';
  if (segment.estimated) return '직선거리 추정';
  return MODE_LABEL[segment.mode] || '';
}

function createRouteWorkbook(rows) {
  const worksheet = XLSX.utils.json_to_sheet(rows, { header: ['순번','장소명','주소','도착','출발','머무는 시간','별명','메모','거리','소요시간','이동 상세'] });
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, '경로');
  return { workbook, worksheet };
}

function exportRouteExcel() {
  if (!routeOrderedPlaces.length || !routeSegments.length) {
    return showToast('먼저 경로를 계산해주세요.');
  }

  if (typeof XLSX === 'undefined') {
    return showToast('Excel 라이브러리를 불러오지 못했습니다.');
  }

  try {
    const rows = buildRouteExportRows();
    const { workbook } = createRouteWorkbook(rows);
    const fileName = `여행경로_${MODE_LABEL[currentMode]}_${new Date().toISOString().slice(0,10)}.xlsx`;
    XLSX.writeFile(workbook, fileName);
    showToast('Excel 파일이 다운로드되었습니다.');
  } catch (err) {
    console.error('Excel 내보내기 오류:', err);
    showToast('Excel 파일 생성에 실패했습니다.');
  }
}

async function exportRoutePdf() {
  if (!routeOrderedPlaces.length || !routeSegments.length) {
    return showToast('먼저 경로를 계산해주세요.');
  }

  const jsPDF = window.jspdf?.jsPDF || window.jsPDF;
  if (!jsPDF || typeof html2canvas === 'undefined') {
    return showToast('PDF를 생성할 라이브러리를 불러오지 못했습니다.');
  }

  let container = null;
  try {
    const rows = buildRouteExportRows();

    container = document.createElement('div');
    container.className = 'pdf-export-capture';
    container.style.position = 'absolute';
    container.style.left = '-10000px';
    container.style.top = '0';
    container.style.width = '794px';
    container.innerHTML = `
      <style>
        .pdf-export-sheet {
          width: 794px;
          padding: 32px;
          background: #ffffff;
          color: #111827;
          font-family: 'Noto Sans KR', Arial, sans-serif;
          box-sizing: border-box;
        }
        .pdf-export-title {
          margin-bottom: 14px;
          font-size: 20px;
          font-weight: 700;
        }
        .pdf-export-meta {
          margin-bottom: 18px;
          color: #4b5563;
          font-size: 12px;
        }
        .pdf-export-table {
          width: 100%;
          border-collapse: collapse;
          table-layout: fixed;
          font-size: 12px;
        }
        .pdf-export-table th,
        .pdf-export-table td {
          border: 1px solid #d1d5db;
          padding: 8px 7px;
          text-align: left;
          vertical-align: top;
          line-height: 1.45;
          word-break: keep-all;
          overflow-wrap: anywhere;
        }
        .pdf-export-table th {
          background: #f3f4f6;
          font-weight: 700;
        }
        .pdf-export-table th:nth-child(1),
        .pdf-export-table td:nth-child(1) { width: 54px; text-align: center; }
        .pdf-export-table th:nth-child(2),
        .pdf-export-table td:nth-child(2) { width: 130px; }
        .pdf-export-table th:nth-child(6),
        .pdf-export-table td:nth-child(6) { width: 70px; }
        .pdf-export-table th:nth-child(7),
        .pdf-export-table td:nth-child(7) { width: 82px; }
      </style>
      <div class="pdf-export-sheet">
        <div class="pdf-export-title">여행 경로</div>
        <div class="pdf-export-meta">${escapeHTML(MODE_LABEL[currentMode])} 기준 · ${escapeHTML(new Date().toISOString().slice(0,10))}</div>
        <table class="pdf-export-table">
          <thead>
            <tr>
              <th>순번</th>
              <th>장소명</th>
              <th>주소</th>
              <th>별명</th>
              <th>메모</th>
              <th>거리</th>
              <th>소요시간</th>
            </tr>
          </thead>
          <tbody>
            ${rows.map(row => `
              <tr>
                <td>${escapeHTML(row.순번)}</td>
                <td>${escapeHTML(row.장소명)}</td>
                <td>${escapeHTML(row.주소)}</td>
                <td>${escapeHTML(row.별명)}</td>
                <td>${escapeHTML(row.메모)}</td>
                <td>${escapeHTML(row.거리)}</td>
                <td>${escapeHTML(row.소요시간)}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    `;
    document.body.appendChild(container);

    const sheet = container.querySelector('.pdf-export-sheet');
    if (!sheet) {
      throw new Error('PDF 변환용 테이블을 생성하지 못했습니다.');
    }

    if (document.fonts?.ready) {
      await document.fonts.ready;
    }

    const canvas = await html2canvas(sheet, {
      backgroundColor: '#ffffff',
      scale: Math.min(window.devicePixelRatio || 1, 2),
      useCORS: true
    });

    const doc = new jsPDF({ unit: 'mm', format: 'a4' });
    const margin = 14;
    const fileName = `여행경로_${MODE_LABEL[currentMode]}_${new Date().toISOString().slice(0,10)}.pdf`;
    const pageWidth = doc.internal.pageSize.getWidth();
    const pageHeight = doc.internal.pageSize.getHeight();
    const imageWidth = pageWidth - margin * 2;
    const imageHeight = canvas.height * imageWidth / canvas.width;
    const printableHeight = pageHeight - margin * 2;
    const imageData = canvas.toDataURL('image/png');

    let offsetY = margin;
    let remainingHeight = imageHeight;
    doc.addImage(imageData, 'PNG', margin, offsetY, imageWidth, imageHeight);
    remainingHeight -= printableHeight;

    while (remainingHeight > 0) {
      doc.addPage();
      offsetY = margin - (imageHeight - remainingHeight);
      doc.addImage(imageData, 'PNG', margin, offsetY, imageWidth, imageHeight);
      remainingHeight -= printableHeight;
    }

    doc.save(fileName);
    showToast('PDF 파일이 다운로드되었습니다.');
  } catch (err) {
    console.error('PDF 내보내기 오류:', err);
    showToast('PDF 파일 생성에 실패했습니다.');
  } finally {
    if (container) document.body.removeChild(container);
  }
}

function formatTimeFull(min) {
  if (min < 60) return `${Math.round(min)}<span>분</span>`;
  return `${Math.floor(min/60)}<span>시간</span> ${Math.round(min%60)}<span>분</span>`;
}

function buildGuideItems(segment) {
  if (currentMode !== 'car' || !Array.isArray(segment.guide)) return [];
  return segment.guide
    .filter(g => g && g.instructions)
    .slice(0, 5)
    .map(g => ({
      distance: formatGuideDistance(g.distance),
      text: escapeHTML(g.instructions)
    }));
}

function formatGuideDistance(meters) {
  const value = Number(meters);
  if (!Number.isFinite(value) || value <= 0) return '도착';
  if (value < 1000) return `${Math.round(value)}m`;
  return `${(value / 1000).toFixed(1)}km`;
}

function escapeHTML(value) {
  return String(value).replace(/[&<>"']/g, char => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#039;'
  }[char]));
}

function escapeAttr(value) {
  return escapeHTML(value);
}

function stripTags(value) {
  return String(value).replace(/<[^>]*>/g, '');
}

function normalizeSuggestionText(value) {
  return stripTags(value).replace(/[^0-9A-Za-z가-힣]/g, '').toLowerCase();
}

function sortSuggestionsByQuery(items, query) {
  const normalizedQuery = normalizeSuggestionText(query);

  return [...items].sort((a, b) => {
    const aTitle = normalizeSuggestionText(a.title || '');
    const bTitle = normalizeSuggestionText(b.title || '');
    const aScore = getSuggestionScore(aTitle, normalizedQuery);
    const bScore = getSuggestionScore(bTitle, normalizedQuery);
    return aScore - bScore;
  });
}

function getSuggestionScore(title, query) {
  if (!query) return 4;
  if (title === query) return 0;
  if (title.startsWith(query)) return 1;
  if (title.includes(query)) return 2;
  return 3;
}

function parseNaverCoord(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return NaN;
  return number / 10000000;
}

function highlightMatch(text, query) {
  const safeText = escapeHTML(text);
  const trimmedQuery = query.trim();
  if (!trimmedQuery) return safeText;

  const safeQuery = escapeHTML(trimmedQuery);
  const escapedRegex = safeQuery.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return safeText.replace(new RegExp(escapedRegex, 'gi'), match => `<strong>${match}</strong>`);
}

// 로딩 표시: 금방 끝나는 계산(캐시된 경로 등)에서 화면이 번쩍이지 않도록 잠깐 기다렸다가 서서히 보여준다
const LOADING_SHOW_DELAY = 160;
let loadingShowTimer = null;
let loadingHideTimer = null;
function setLoading(active, text = '') {
  const el = document.getElementById('loading');
  if (!el) return;
  if (text) document.getElementById('loading-text').textContent = text;
  if (active && text) updateLoadingSteps(text);
  clearTimeout(loadingHideTimer);
  if (active) {
    if (el.classList.contains('active')) { el.classList.add('visible'); return; }
    if (loadingShowTimer) return;
    loadingShowTimer = setTimeout(() => {
      loadingShowTimer = null;
      el.classList.add('active');
      requestAnimationFrame(() => el.classList.add('visible'));
    }, prefersReducedMotion() ? 0 : LOADING_SHOW_DELAY);
    return;
  }
  clearTimeout(loadingShowTimer);
  loadingShowTimer = null;
  if (!el.classList.contains('active')) { resetLoadingBar(); return; }
  const fill = document.getElementById('loading-bar-fill');
  if (fill) fill.style.width = '100%'; // 끝날 때 막대를 끝까지 채우고 사라진다
  el.classList.remove('visible');
  loadingHideTimer = setTimeout(() => {
    el.classList.remove('active');
    resetLoadingBar();
  }, prefersReducedMotion() ? 0 : 280);
}

function resetLoadingBar() {
  const fill = document.getElementById('loading-bar-fill');
  if (!fill) return;
  fill.style.transition = 'none';
  fill.style.width = '10%';
  void fill.offsetWidth; // 다음 로딩은 처음부터 다시 차오르게
  fill.style.transition = '';
}

let toastTimer = null;
function showToast(msg) {
  const t = document.getElementById('toast');
  if (!t) return;
  clearTimeout(toastTimer);
  if (t.classList.contains('show') && t.textContent !== msg && !prefersReducedMotion()) {
    // 이미 떠 있으면 내용만 살짝 튕기듯 바꾼다 (앞 알림이 갑자기 사라졌다 다시 올라오지 않게)
    t.animate([{ transform: 'translateX(-50%) scale(.96)' }, { transform: 'translateX(-50%) scale(1)' }], { duration: 220, easing: 'cubic-bezier(.3,1.4,.5,1)' });
  }
  t.textContent = msg;
  t.classList.add('show');
  toastTimer = setTimeout(() => t.classList.remove('show'), 3000);
}

function createMarkerBubbleContent(index, place) {
  const detailAddress = place.addr || place.address || '';
  return `
    <div style="font-family: 'Noto Sans KR', sans-serif; background: white; border-radius: 10px; padding: 10px; max-width: 280px; box-shadow: 0 2px 10px rgba(0,0,0,0.12);">
      <div style="display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; margin-bottom: 8px;">
        <div style="flex: 1;">
          <div style="font-size: 13px; font-weight: 700; color: #1a202c; line-height: 1.2;">${escapeHTML(place.originalName || '')}</div>
          ${detailAddress ? `<div style="font-size: 11px; color: #64748b; margin-top: 4px; line-height: 1.3;">${escapeHTML(detailAddress)}</div>` : ''}
        </div>
        <button onclick="closeMarkerBubble(${index})" style="background: none; border: none; color: #94a3b8; font-size: 16px; cursor: pointer; padding: 0; width: 20px; height: 20px;">✕</button>
      </div>
      <div style="margin-bottom: 8px;">
        <label style="font-size: 11px; color: #64748b; display: block; margin-bottom: 4px;">별명</label>
        <input id="bubble-nickname-${index}" type="text" value="${escapeHTML(place.nickname || '')}" placeholder="예: 맛집, 숙소 등" style="width: 100%; border: 1px solid #e2e8f0; border-radius: 6px; padding: 7px 9px; font-size: 12px; color: #1a202c; box-sizing: border-box;">
      </div>
      <div style="margin-bottom: 8px;">
        <label style="font-size: 11px; color: #64748b; display: block; margin-bottom: 4px;">설명</label>
        <textarea id="bubble-memo-${index}" placeholder="간단한 설명을 입력하세요" style="width: 100%; border: 1px solid #e2e8f0; border-radius: 6px; padding: 7px 9px; font-size: 12px; color: #1a202c; box-sizing: border-box; min-height: 48px; max-height: 80px;">${escapeHTML(place.memo || '')}</textarea>
      </div>
      <div style="display:flex; justify-content:flex-end; gap: 6px;">
        <button onclick="closeMarkerBubble(${index})" style="padding: 6px 10px; border: 1px solid #e2e8f0; border-radius: 6px; background: #f8fafc; color: #475569; font-size: 12px; cursor: pointer;">취소</button>
        <button onclick="saveMarkerBubble(${index})" style="padding: 6px 10px; border: none; border-radius: 6px; background: #1A56DB; color: white; font-size: 12px; cursor: pointer;">저장</button>
      </div>
    </div>
  `;
}

function saveMarkerBubble(index) {
  const place = mapViewPlaces[index] || routeOrderedPlaces[index];
  if (!place) return;

  const nicknameInput = document.getElementById(`bubble-nickname-${index}`);
  const memoInput = document.getElementById(`bubble-memo-${index}`);
  if (nicknameInput) place.nickname = nicknameInput.value.trim();
  if (memoInput) place.memo = memoInput.value.trim();

  if (currentOpenInfoWindow) {
    currentOpenInfoWindow.close();
    currentOpenInfoWindow = null;
  }
  showToast('별명과 설명이 저장되었습니다.');
}

function closeMarkerBubble(index) {
  if (currentOpenInfoWindow) {
    currentOpenInfoWindow.close();
    currentOpenInfoWindow = null;
  }
}

document.addEventListener('DOMContentLoaded', () => {
  window._domReady = true;
  if (window._mapReady) startApp();
});

// ─── MOTION & EXTRA FEATURES ─────────────────────────────────
// 움직임은 사용자가 '동작 줄이기'를 켜 두면 모두 생략한다.
function prefersReducedMotion() {
  return window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}
const easeOutCubic = t => 1 - Math.pow(1 - t, 3);
const easeInOutCubic = t => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

// 1) 시작 화면 스크롤 스토리: 화면에 들어온 단계에 맞춰 그림 상태를 바꾼다
function initStartStory() {
  const screen = document.getElementById('start-screen');
  const stage = document.getElementById('story-stage');
  const steps = document.querySelectorAll('.story-step');
  if (!screen || !stage || !steps.length || !('IntersectionObserver' in window)) return;
  const observer = new IntersectionObserver(entries => {
    entries.forEach(entry => {
      if (!entry.isIntersecting) return;
      const step = entry.target.dataset.step;
      stage.dataset.state = step;
      steps.forEach(el => el.classList.toggle('active', el.dataset.step === step));
      if (step === '1') playStoryTyping();
    });
  }, { root: screen, rootMargin: '-45% 0px -45% 0px', threshold: 0 });
  steps.forEach(step => observer.observe(step));
}

// 1단계 그림: 떠오르는 장소를 하나씩 입력하는 장면 (입력할 때마다 지도에 점과 선이 생김)
const STORY_TYPING_PLACES = ['시장', '카페', '미술관'];
let storyTypingToken = 0;

function playStoryTyping() {
  const stage = document.getElementById('story-stage');
  const text = document.getElementById('type-text');
  const chips = document.getElementById('type-chips');
  if (!stage || !text || !chips) return;
  const token = ++storyTypingToken;
  const chipHtml = (name, i) => `<span class="type-chip" style="--c:${['#FF8800', '#1A56DB', '#7E3AF2'][i]}">${escapeHTML(name)}</span>`;

  if (prefersReducedMotion()) {
    chips.innerHTML = STORY_TYPING_PLACES.map(chipHtml).join('');
    text.textContent = '';
    stage.dataset.typed = '4';
    return;
  }

  stage.dataset.typed = '0';
  chips.innerHTML = '';
  text.textContent = '';
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  (async () => {
    await wait(350);
    for (let i = 0; i < STORY_TYPING_PLACES.length; i++) {
      const name = STORY_TYPING_PLACES[i];
      for (let c = 1; c <= name.length; c++) {
        if (token !== storyTypingToken) return;
        text.textContent = name.slice(0, c);
        await wait(170 + Math.random() * 90); // 사람 손처럼 살짝 불규칙하게
      }
      await wait(320);
      if (token !== storyTypingToken) return;
      text.textContent = '';
      chips.insertAdjacentHTML('beforeend', chipHtml(name, i));
      stage.dataset.typed = String(i + 1); // 지도에 점이 생기고 선이 이어짐
      await wait(380);
    }
    if (token !== storyTypingToken) return;
    stage.dataset.typed = '4'; // 마지막으로 도착지까지 선을 이음
  })();
}

function scrollStartStory() {
  document.getElementById('story')?.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
}

function scrollStartTop() {
  const screen = document.getElementById('start-screen');
  if (!screen) return;
  screen.scrollTo({ top: 0, behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
  setTimeout(focusFirstEmptyStartInput, prefersReducedMotion() ? 0 : 450);
}

function focusFirstEmptyStartInput() {
  const index = Math.max(0, startPlaces.findIndex(p => !p.value.trim()));
  const input = document.getElementById(getStartInputId(index));
  if (input) input.focus({ preventScroll: true });
}

// 2) 시작 화면 → 지도 화면 전환: 입력 카드가 왼쪽 사이드바로 옮겨 가는 듯한 모핑 (View Transitions API)
function hideStartScreenWithTransition() {
  const screen = document.getElementById('start-screen');
  if (!screen || screen.classList.contains('hidden')) return;
  const card = screen.querySelector('.start-card');
  const target = document.querySelector('.sidebar .input-section');
  const hide = () => {
    if (card) card.style.viewTransitionName = '';
    if (target) target.style.viewTransitionName = 'hue-card';
    screen.classList.add('hidden');
  };
  if (!document.startViewTransition || prefersReducedMotion()) {
    hide();
    return;
  }
  if (card) card.style.viewTransitionName = 'hue-card';
  const transition = document.startViewTransition(hide);
  transition.finished.finally(() => {
    if (target) target.style.viewTransitionName = '';
    refreshMapLayout();
  });
}

// 3) 미션 단계식 로딩 표시
const LOADING_STEPS = ['resolve', 'order', 'route'];
function loadingStepFromText(text) {
  if (/순서/.test(text)) return 'order';
  if (/경로|공항|거리/.test(text)) return 'route';
  return 'resolve';
}

function updateLoadingSteps(text) {
  const step = loadingStepFromText(text);
  const activeIndex = LOADING_STEPS.indexOf(step);
  document.querySelectorAll('.loading-steps li').forEach(li => {
    const index = LOADING_STEPS.indexOf(li.dataset.step);
    li.classList.toggle('done', index < activeIndex);
    li.classList.toggle('active', index === activeIndex);
  });
  const fill = document.getElementById('loading-bar-fill');
  if (fill) fill.style.width = `${[22, 55, 85][activeIndex]}%`;
}

// 4) 총 거리/시간 숫자 카운트업
function animateValue(el, to, format, duration = 750) {
  if (!el) return;
  const from = Number.isFinite(el.__value) ? el.__value : 0;
  el.__value = to;
  cancelAnimationFrame(el.__raf);
  if (prefersReducedMotion() || Math.abs(to - from) < 1e-6) {
    el.innerHTML = format(to);
    return;
  }
  const start = performance.now();
  const tick = now => {
    const t = Math.min(1, (now - start) / duration);
    el.innerHTML = format(from + (to - from) * easeOutCubic(t));
    if (t < 1) el.__raf = requestAnimationFrame(tick);
  };
  el.__raf = requestAnimationFrame(tick);
}

// 5) 지도 경로를 출발지부터 차례로 그려 나가는 애니메이션
let routeRevealToken = 0;
function animateRouteReveal(lines, pins = [], options = {}) {
  const token = ++routeRevealToken;
  if (prefersReducedMotion() || !lines.length) return;
  const lineGroup = new Map();

  // 같은 좌표 배열을 쓰는 선(흰 테두리 + 노선색)은 한 묶음으로 동시에 그린다
  const groups = [];
  lines.forEach(line => {
    const full = line.__fullPath;
    if (!full || full.length < 2) return;
    const last = groups[groups.length - 1];
    if (last && last.full === full) last.lines.push(line);
    else groups.push({ full, lines: [line] });
    lineGroup.set(line, groups.length - 1);
  });
  if (!groups.length) return;

  // 점 개수만큼 시간을 주면 촘촘한 도심 구간이 지나치게 느리고 긴 직선 구간은 순식간에 지나간다.
  // 점 개수와 실제 길이를 섞어 써서 선이 일정한 속도로 그려지는 것처럼 보이게 한다.
  const lengths = groups.map(g => {
    let d = 0;
    g.cum = [0];
    for (let k = 1; k < g.full.length; k++) {
      const a = g.full[k - 1], b = g.full[k];
      d += Math.hypot(a.lat() - b.lat(), (a.lng() - b.lng()) * Math.cos(a.lat() * Math.PI / 180));
      g.cum.push(d);
    }
    return d;
  });
  const totalLength = lengths.reduce((a, b) => a + b, 0) || 1;
  const totalPoints = groups.reduce((a, g) => a + g.full.length, 0) || 1;
  const weights = groups.map((g, i) => 0.75 * lengths[i] / totalLength + 0.25 * g.full.length / totalPoints + 0.002);
  const totalWeight = weights.reduce((a, b) => a + b, 0);
  const duration = options.quick ? 650 : Math.min(2000, 800 + groups.length * 120);
  groups.forEach(g => g.lines.forEach(line => line.setPath([g.full[0]])));

  // 핀은 선이 그 장소에 닿는 순간 떨어진다 (이징 곡선을 거꾸로 풀어 시각을 구함)
  const timeAtProgress = fraction => {
    let lo = 0, hi = 1;
    for (let k = 0; k < 24; k++) { const mid = (lo + hi) / 2; if (easeInOutCubic(mid) < fraction) lo = mid; else hi = mid; }
    return hi * duration;
  };
  const groupEnd = [];
  weights.reduce((acc, w, i) => (groupEnd[i] = acc + w), 0);
  pins.forEach(({ el, lineIndex }) => {
    if (!el) return;
    let delay = 0;
    if (lineIndex !== null && lineIndex !== undefined && lineIndex >= 0) {
      const g = lineGroup.get(lines[lineIndex]);
      if (g !== undefined) delay = Math.max(0, timeAtProgress(groupEnd[g] / totalWeight) - 180);
    }
    el.style.setProperty('--pin-delay', `${Math.round(delay)}ms`);
  });

  const start = performance.now();
  const frame = now => {
    if (token !== routeRevealToken) return;
    const progress = easeInOutCubic(Math.min(1, (now - start) / duration)) * totalWeight;
    let acc = 0;
    groups.forEach((g, i) => {
      const local = Math.max(0, Math.min(1, (progress - acc) / weights[i]));
      acc += weights[i];
      // 끝점을 점과 점 사이에서도 보간해서, 점이 두 개뿐인 직선 구간도 한 번에 툭 나타나지 않고 미끄러지듯 그려진다
      const drawnKey = local >= 1 ? 'done' : local <= 0 ? 'none' : local.toFixed(3);
      if (g.drawn === drawnKey) return;
      g.drawn = drawnKey;
      if (local >= 1) { g.lines.forEach(line => line.setPath(g.full)); return; }
      if (local <= 0) { g.lines.forEach(line => line.setPath([g.full[0]])); return; }
      const target = local * g.cum[g.cum.length - 1];
      let k = 1;
      while (k < g.cum.length - 1 && g.cum[k] < target) k++;
      const a = g.full[k - 1], b = g.full[k];
      const span = (g.cum[k] - g.cum[k - 1]) || 1;
      const t = Math.max(0, Math.min(1, (target - g.cum[k - 1]) / span));
      const head = new google.maps.LatLng(a.lat() + (b.lat() - a.lat()) * t, a.lng() + (b.lng() - a.lng()) * t);
      const path = [...g.full.slice(0, k), head];
      g.lines.forEach(line => line.setPath(path));
    });
    if (now - start < duration) requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
  // 브라우저 탭이 뒤에 있으면 애니메이션이 멈추므로, 시간이 지나면 선을 바로 완성한다
  setTimeout(() => {
    if (token !== routeRevealToken) return;
    groups.forEach(g => { if (g.drawn !== 'done') g.lines.forEach(line => line.setPath(g.full)); g.drawn = 'done'; });
  }, duration + 250);
}

// 6) 결과 목록이 위에서부터 차례로 나타나기
let revealNextResult = false;
let revealSoftNext = false; // 날짜 탭을 바꿀 때처럼 가볍게 바뀌는 경우
function revealResultList(soft = false) {
  const list = document.querySelector('#route-result .route-steps');
  if (!list || prefersReducedMotion()) return;
  [...list.children].forEach((child, i) => child.style.setProperty('--i', Math.min(i, soft ? 10 : 14)));
  list.classList.add('reveal');
  if (soft) list.classList.add('soft');
}

// 순서를 바꾼 뒤 카드가 원래 자리에서 새 자리로 미끄러져 가게 한다 (FLIP: 처음 위치 → 마지막 위치)
function captureStepRects() {
  const list = document.querySelector('#route-result .route-steps');
  if (!list) return null;
  const base = list.getBoundingClientRect().top;
  const rects = new Map();
  list.querySelectorAll('.step-item[data-key]').forEach(el => rects.set(el.dataset.key, el.getBoundingClientRect().top - base));
  return rects;
}

function playStepFlip(before, movedKey) {
  const list = document.querySelector('#route-result .route-steps');
  if (!before || !list || prefersReducedMotion()) return;
  const base = list.getBoundingClientRect().top;
  const easing = 'cubic-bezier(.2,.8,.2,1)';
  list.querySelectorAll(':scope > *').forEach(el => {
    if (!el.classList.contains('step-item')) {
      // 구간 정보 줄은 카드가 자리 잡은 뒤에 살며시 나타난다
      el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 260, delay: 160, easing: 'ease-out', fill: 'backwards' });
      return;
    }
    const old = before.get(el.dataset.key);
    if (old === undefined) return;
    const dy = old - (el.getBoundingClientRect().top - base);
    const moved = el.dataset.key === movedKey;
    if (Math.abs(dy) < 1 && !moved) return;
    el.animate([
      { transform: `translateY(${dy}px)${moved ? ' scale(1.02)' : ''}`, zIndex: moved ? 5 : 1 },
      { transform: 'none', zIndex: moved ? 5 : 1 }
    ], { duration: moved ? 380 : 320, easing });
    if (moved) {
      el.querySelector('.step-card')?.animate(
        [{ boxShadow: '0 0 0 2px rgba(61,73,224,.55), 0 12px 28px rgba(28,30,74,.16)' }, { boxShadow: '0 0 0 2px rgba(61,73,224,0), 0 0 0 rgba(28,30,74,0)' }],
        { duration: 900, easing: 'ease-out' });
    }
  });
}

// 교통수단 탭: 선택 표시가 다음 탭으로 미끄러져 간다
function moveTabIndicator(instant = false) {
  const tabs = document.querySelector('.transport-tabs');
  const active = tabs?.querySelector('.t-tab.active');
  if (!tabs || !active || !active.offsetWidth) return;
  let pill = tabs.querySelector('.t-indicator');
  if (!pill) {
    pill = document.createElement('span');
    pill.className = 't-indicator';
    pill.setAttribute('aria-hidden', 'true');
    tabs.prepend(pill);
    instant = true;
  }
  if (instant) pill.style.transition = 'none';
  pill.style.width = `${active.offsetWidth}px`;
  pill.style.height = `${active.offsetHeight}px`;
  pill.style.transform = `translate(${active.offsetLeft}px, ${active.offsetTop}px)`;
  tabs.classList.add('has-indicator');
  if (instant) { void pill.offsetWidth; pill.style.transition = ''; }
}

(function watchTabIndicator() {
  const tabs = document.querySelector('.transport-tabs');
  if (!tabs) return;
  if ('ResizeObserver' in window) new ResizeObserver(() => moveTabIndicator(true)).observe(tabs);
  else window.addEventListener('resize', () => moveTabIndicator(true));
})();

// 7) 경로 공유 링크 (주소창에 경로를 담아서 새로고침·공유해도 그대로 열림)
function buildShareState() {
  if (!routeOrderedPlaces.length) return null;
  return {
    v: 1,
    m: currentMode,
    p: routeOrderedPlaces.map(p => [
      p.originalName || p.name || p.value || '',
      Number(p.lat.toFixed(6)),
      Number(p.lng.toFixed(6))
    ])
  };
}

function updateShareHash() {
  const state = buildShareState();
  if (!state) return;
  const hash = '#r=' + encodeURIComponent(JSON.stringify(state));
  if (location.hash !== hash) history.replaceState(null, '', hash);
}

async function copyShareLink() {
  const state = buildShareState();
  if (!state) return showToast('먼저 경로를 만들어 주세요.');
  updateShareHash();
  const url = location.href;
  try {
    await navigator.clipboard.writeText(url);
  } catch (e) {
    const temp = document.createElement('textarea');
    temp.value = url;
    temp.style.position = 'fixed';
    temp.style.opacity = '0';
    document.body.appendChild(temp);
    temp.select();
    document.execCommand('copy');
    temp.remove();
  }
  showToast('경로 링크를 복사했어요. 같은 컴퓨터의 브라우저에 붙여 넣으면 이 경로가 열려요.');
}

function applySharedRouteFromUrl() {
  if (!location.hash.startsWith('#r=')) return false;
  try {
    const state = JSON.parse(decodeURIComponent(location.hash.slice(3)));
    if (!state || !Array.isArray(state.p) || state.p.length < 2) return false;
    const valid = state.p.every(item => Array.isArray(item) && item[0] && Number.isFinite(item[1]) && Number.isFinite(item[2]));
    if (!valid) return false;
    const toItem = (item, type) => ({
      type,
      value: String(item[0]),
      place: { value: String(item[0]), title: String(item[0]), lat: item[1], lng: item[2], address: '' }
    });
    startPlaces = [
      toItem(state.p[0], 'start'),
      ...state.p.slice(1, -1).map(item => toItem(item, 'mid')),
      { type: 'mid', value: '', place: null },
      toItem(state.p[state.p.length - 1], 'end')
    ];
    if (MODE_LABEL[state.m]) {
      currentMode = state.m;
      setMode(state.m);
    }
    renderStartPlaceList();
    submitStartRoute();
    return true;
  } catch (e) {
    return false;
  }
}

// 8) 현재 위치를 숙소(출발지)로
function useCurrentLocationAsStart(button) {
  if (!navigator.geolocation) return showToast('이 브라우저는 위치 기능을 지원하지 않아요.');
  button?.classList.add('busy');
  navigator.geolocation.getCurrentPosition(
    position => {
      button?.classList.remove('busy');
      const { latitude: lat, longitude: lng } = position.coords;
      startPlaces[0] = {
        ...startPlaces[0],
        value: '현재 위치',
        place: { value: '현재 위치', title: '현재 위치', lat, lng, address: '' }
      };
      renderStartPlaceList();
      showToast('현재 위치를 숙소로 정했어요.');
    },
    () => {
      button?.classList.remove('busy');
      showToast('위치 권한을 허용하면 현재 위치를 숙소로 쓸 수 있어요.');
    },
    { enableHighAccuracy: true, timeout: 8000, maximumAge: 60000 }
  );
}

// 9) 단축키: 시작 화면에서 / 를 누르면 비어 있는 첫 입력칸으로
document.addEventListener('keydown', event => {
  if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) return;
  const tag = (document.activeElement?.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'textarea' || document.activeElement?.isContentEditable) return;
  const screen = document.getElementById('start-screen');
  if (!screen || screen.classList.contains('hidden')) return;
  event.preventDefault();
  scrollStartTop();
});

document.addEventListener('DOMContentLoaded', initStartStory);

// ─── 계정 / 인기 코스 / AI 추천 ───────────────────────────────
let currentUser = null;
let popularData = null;
let aiRecoData = null;
let aiRecoLoading = false;
let recoTab = 'ai';
let authTab = 'login';
let lastFocusBeforeModal = null;

async function apiJson(url, options = {}) {
  const response = await fetch(url, {
    credentials: 'same-origin',
    headers: options.body ? { 'Content-Type': 'application/json' } : undefined,
    ...options
  });
  let data = {};
  try { data = await response.json(); } catch (e) { /* 빈 응답 */ }
  if (!response.ok) throw new Error(data.error || `요청 실패 (HTTP ${response.status})`);
  return data;
}

function renderAccountAreas() {
  document.querySelectorAll('[data-account-area]').forEach(area => {
    if (currentUser) {
      area.innerHTML = `
        <span class="account-chip" title="로그인됨">
          <span class="account-avatar" aria-hidden="true">${escapeHTML(currentUser.slice(0, 1))}</span>
          <span class="account-name">${escapeHTML(currentUser)}님</span>
        </span>
        <button type="button" class="account-btn ghost" onclick="logoutUser()">로그아웃</button>`;
    } else {
      area.innerHTML = `<button type="button" class="account-btn" onclick="openAuthModal('login')">로그인</button>`;
    }
  });
}

async function initAccount() {
  renderAccountAreas();
  try {
    const me = await apiJson('/api/auth/me');
    currentUser = me.username || null;
  } catch (e) {
    currentUser = null;
  }
  renderAccountAreas();
  // 이미 로그인된 상태로 처음 들어오면, 이 브라우저 탭에서 한 번만 AI 추천창을 자동으로 띄움
  let shown = false;
  try { shown = sessionStorage.getItem('hue_ai_shown') === '1'; } catch (e) { /* 무시 */ }
  if (currentUser && !shown && !location.hash.startsWith('#r=')) openRecoModal('ai');
}

// 모달 공통 (Esc 로 닫기, 포커스 되돌리기)
function openModal(id) {
  const modal = document.getElementById(id);
  if (!modal) return;
  lastFocusBeforeModal = document.activeElement;
  modal.hidden = false;
  requestAnimationFrame(() => modal.classList.add('open'));
}

function closeModal(id) {
  const modal = document.getElementById(id);
  if (!modal || modal.hidden) return;
  modal.classList.remove('open');
  const finish = () => { modal.hidden = true; };
  if (prefersReducedMotion()) finish();
  else setTimeout(finish, 180);
  if (lastFocusBeforeModal && lastFocusBeforeModal.focus) lastFocusBeforeModal.focus({ preventScroll: true });
}

document.addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  closeModal('auth-modal');
  closeModal('reco-modal');
});
document.addEventListener('click', event => {
  if (event.target.classList?.contains('modal-overlay')) closeModal(event.target.id);
});

function openAuthModal(tab = 'login') {
  setAuthTab(tab);
  document.getElementById('auth-error').textContent = '';
  openModal('auth-modal');
  setTimeout(() => document.getElementById('auth-username')?.focus(), 60);
}
function closeAuthModal() { closeModal('auth-modal'); }

function setAuthTab(tab) {
  authTab = tab;
  document.querySelectorAll('.auth-tab').forEach(b => b.classList.toggle('active', b.dataset.authTab === tab));
  const isLogin = tab === 'login';
  document.getElementById('auth-title').textContent = isLogin ? '다시 오셨네요' : 'HUE 계정 만들기';
  document.getElementById('auth-sub').textContent = isLogin
    ? '로그인하면 내 여행 기록을 바탕으로 AI가 코스를 추천해 드려요.'
    : '아이디는 한글·영문·숫자 2~20자, 비밀번호는 6자 이상이에요.';
  document.getElementById('auth-submit').textContent = isLogin ? '로그인' : '가입하고 시작하기';
  document.getElementById('auth-password').autocomplete = isLogin ? 'current-password' : 'new-password';
  document.getElementById('auth-error').textContent = '';
}

async function submitAuth(event) {
  event.preventDefault();
  const button = document.getElementById('auth-submit');
  const errorBox = document.getElementById('auth-error');
  const username = document.getElementById('auth-username').value.trim();
  const password = document.getElementById('auth-password').value;
  errorBox.textContent = '';
  button.disabled = true;
  try {
    const data = await apiJson(authTab === 'login' ? '/api/auth/login' : '/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ username, password })
    });
    currentUser = data.username;
    document.getElementById('auth-password').value = '';
    aiRecoData = null;
    renderAccountAreas();
    closeAuthModal();
    showToast(data.isNew ? `${currentUser}님, 가입을 환영해요.` : `${currentUser}님, 반가워요.`);
    if (routeOrderedPlaces.length) recordCurrentTrip();
    openRecoModal('ai'); // 로그인하면 AI 추천창을 바로 띄움
  } catch (error) {
    errorBox.textContent = error.message;
  } finally {
    button.disabled = false;
  }
}

async function logoutUser() {
  try { await apiJson('/api/auth/logout', { method: 'POST', body: '{}' }); } catch (e) { /* 무시 */ }
  currentUser = null;
  aiRecoData = null;
  try { sessionStorage.removeItem('hue_ai_shown'); } catch (e) { /* 무시 */ }
  renderAccountAreas();
  showToast('로그아웃했어요.');
}

// 로그인한 사용자가 경로를 만들면 기록 → 인기 코스 분석과 AI 추천에 반영
async function recordCurrentTrip() {
  if (!currentUser || routeOrderedPlaces.length < 2) return;
  try {
    const result = await apiJson('/api/trips', {
      method: 'POST',
      body: JSON.stringify({
        mode: currentMode,
        places: routeOrderedPlaces.map(p => ({
          name: p.originalName || p.name || p.value,
          lat: p.lat,
          lng: p.lng,
          addr: p.addr || ''
        }))
      })
    });
    if (result.saved) {
      popularData = null;
      aiRecoData = null;
    }
  } catch (e) { /* 기록 실패는 경로 사용에 영향 없음 */ }
}

// 추천 경로를 실제 경로 계산으로 넘기기
function loadRouteFromPlaces(list) {
  const items = list.filter(p => p && Number.isFinite(p.lat) && Number.isFinite(p.lng));
  if (items.length < 2) return showToast('장소가 2곳 이상 있어야 경로를 만들 수 있어요.');
  const toItem = (p, type) => ({
    type,
    value: p.name,
    place: { value: p.name, title: p.name, lat: p.lat, lng: p.lng, address: p.addr || '', countryCode: p.country || '' }
  });
  startPlaces = [
    toItem(items[0], 'start'),
    ...items.slice(1, -1).map(p => toItem(p, 'mid')),
    { type: 'mid', value: '', place: null },
    toItem(items[items.length - 1], 'end')
  ];
  closeModal('reco-modal');
  renderStartPlaceList();
  submitStartRoute();
}

function routeChainHtml(places) {
  return `<ol class="route-chain">${places.map((p, i) => {
    const color = i === 0 ? '#0E9F6E' : i === places.length - 1 ? '#E02424' : PIN_COLORS[i % PIN_COLORS.length];
    return `<li style="--dot:${color}"><span class="chain-dot"></span><span class="chain-name">${escapeHTML(p.name)}</span></li>`;
  }).join('')}</ol>`;
}

// 인기 코스
async function loadPopular(force = false) {
  if (popularData && !force) return popularData;
  popularData = await apiJson('/api/popular');
  return popularData;
}

function regionLabel(route) {
  const parts = route.overseas ? [route.countryName, route.region, route.area] : [route.region, route.area];
  return [...new Set(parts.filter(Boolean))].map(escapeHTML).join(' · ');
}

function popularCardHtml(route, index) {
  return `<article class="course-card">
    <div class="course-top">
      <span class="course-region">${regionLabel(route)}</span>
      <span class="course-stat">${route.similarTrips}개 여행과 비슷해요</span>
    </div>
    <h3 class="course-title">${escapeHTML(route.title)}</h3>
    ${routeChainHtml(route.places)}
    <div class="course-foot">
      <span>${route.places.length}곳 · 모두 ${Math.max(1, Math.ceil(route.maxSpanKm || 0))}km 안</span>
      <button type="button" class="course-btn" onclick="usePopularRoute(${index})">이 코스로 경로 만들기</button>
    </div>
  </article>`;
}

function usePopularRoute(index) {
  const route = popularData?.routes?.[index];
  if (route) loadRouteFromPlaces(route.places);
}

let popularRegionFilter = '전체';

function regionFilterHtml(data, target) {
  const list = data.regions || [];
  const hasBoth = list.some(r => r.overseas) && list.some(r => !r.overseas);
  const regions = ['전체', ...(hasBoth ? ['해외', '국내'] : []), ...list.map(r => r.name)];
  if (regions.length <= 2) return '';
  return `<div class="region-filter" role="tablist" aria-label="지역 고르기">${regions.map(name => `
    <button type="button" role="tab" class="region-chip${name === popularRegionFilter ? ' active' : ''}"
      aria-selected="${name === popularRegionFilter}" onclick="setPopularRegion('${escapeAttr(name)}', '${target}')">${escapeHTML(name)}</button>`).join('')}</div>`;
}

function filteredPopularRoutes(data) {
  return (data.routes || [])
    .map((route, index) => ({ route, index }))
    .filter(item => popularRegionFilter === '전체'
      || (popularRegionFilter === '해외' && item.route.overseas)
      || (popularRegionFilter === '국내' && !item.route.overseas)
      || item.route.region === popularRegionFilter);
}

function setPopularRegion(name, target) {
  popularRegionFilter = name;
  if (target === 'modal') renderPopularReco();
  else renderPopularSection();
}

function popularMetaText(data) {
  const parts = [];
  if (data.sampleTrips) parts.push(`AI가 만든 가상 여행 ${data.sampleTrips}개(해외 위주)`);
  if (data.userTrips) parts.push(`실제 사용자 기록 ${data.userTrips}개`);
  return parts.length ? `${parts.join(' + ')}를 분석해, 같은 지역에서 함께 많이 들른 장소끼리 묶었어요. 한 코스의 장소는 모두 서로 ${data.dayTripMaxKm || 10}km 안이에요.` : '';
}

async function renderPopularSection() {
  const section = document.getElementById('popular-section');
  const list = document.getElementById('popular-list');
  if (!section || !list) return;
  try {
    const data = await loadPopular();
    if (!data.routes || !data.routes.length) return; // 데이터가 없으면 섹션을 숨긴 채로 둠
    document.getElementById('popular-meta').textContent = popularMetaText(data);
    const items = filteredPopularRoutes(data).slice(0, popularRegionFilter === '전체' ? 6 : 12);
    list.innerHTML = regionFilterHtml(data, 'section') + items.map(item => popularCardHtml(item.route, item.index)).join('');
    section.hidden = false;
  } catch (e) {
    section.hidden = true;
  }
}

// 추천 모달
function openRecoModal(tab = 'ai') {
  if (tab === 'ai') {
    try { sessionStorage.setItem('hue_ai_shown', '1'); } catch (e) { /* 무시 */ }
  }
  openModal('reco-modal');
  setRecoTab(tab);
}
function closeRecoModal() { closeModal('reco-modal'); }

function setRecoTab(tab) {
  recoTab = tab;
  document.querySelectorAll('.reco-tab').forEach(b => {
    b.classList.toggle('active', b.dataset.recoTab === tab);
    b.setAttribute('aria-selected', String(b.dataset.recoTab === tab));
  });
  if (tab === 'ai') renderAiReco();
  else if (tab === 'mine') renderMyTrips();
  else renderPopularReco();
}

async function renderPopularReco() {
  const body = document.getElementById('reco-body');
  body.innerHTML = recoSkeleton('여행 기록을 분석하는 중이에요');
  try {
    const data = await loadPopular();
    if (recoTab !== 'popular') return;
    if (!data.routes || !data.routes.length) {
      body.innerHTML = `<div class="reco-empty">
        <p>아직 분석할 여행 기록이 없어요.</p>
        <p class="muted">서버를 처음 켜면 샘플 여행 100개를 한 번만 자동으로 만들어요. 1~3분 뒤에 다시 열어 보세요.</p>
      </div>`;
      return;
    }
    const top = (data.topPlaces || []).slice(0, 8).map(p => `<li><span>${escapeHTML(p.name)}</span><b>${p.visits}</b></li>`).join('');
    body.innerHTML = `
      <p class="reco-meta">${escapeHTML(popularMetaText(data))}</p>
      <div class="reco-top-places"><h3>가장 많이 들른 곳</h3><ol>${top}</ol></div>
      ${regionFilterHtml(data, 'modal')}
      <div class="course-list">${filteredPopularRoutes(data).map(item => popularCardHtml(item.route, item.index)).join('')}</div>`;
  } catch (error) {
    body.innerHTML = `<div class="reco-empty"><p>${escapeHTML(error.message)}</p></div>`;
  }
}

function recoSkeleton(text) {
  return `<div class="reco-loading" role="status">
    <div class="reco-loading-text"><span class="ai-spark" aria-hidden="true"></span>${escapeHTML(text)}</div>
    ${[0, 1].map(() => `<div class="skeleton-card"><span></span><span></span><span></span></div>`).join('')}
  </div>`;
}

async function renderAiReco(force = false) {
  const body = document.getElementById('reco-body');
  if (!currentUser) {
    body.innerHTML = `<div class="reco-empty">
      <p><b>로그인하면 AI가 내 여행 기록을 보고 코스를 추천해 드려요.</b></p>
      <p class="muted">기록이 없어도 많이 가는 장소와 계절을 반영해서 추천해요.</p>
      <button type="button" class="start-action reco-login-btn" onclick="closeRecoModal(); openAuthModal('login')">로그인하기</button>
    </div>`;
    return;
  }
  if (aiRecoData && !force) {
    body.innerHTML = aiRecoHtml(aiRecoData);
    return;
  }
  if (aiRecoLoading) {
    body.innerHTML = recoSkeleton(`${currentUser}님의 여행 취향을 분석하는 중이에요`);
    return;
  }
  aiRecoLoading = true;
  body.innerHTML = recoSkeleton(`${currentUser}님의 여행 취향을 분석하는 중이에요`);
  try {
    aiRecoData = await apiJson(`/api/ai-recommend${force ? '?force=1' : ''}`);
    if (recoTab === 'ai') body.innerHTML = aiRecoHtml(aiRecoData);
  } catch (error) {
    if (recoTab === 'ai') {
      body.innerHTML = `<div class="reco-empty">
        <p><b>AI 추천을 불러오지 못했어요.</b></p>
        <p class="muted">${escapeHTML(error.message)}</p>
        <button type="button" class="course-btn" onclick="renderAiReco(true)">다시 시도</button>
      </div>`;
    }
  } finally {
    aiRecoLoading = false;
  }
}

function aiRecoHtml(data) {
  const basis = data.basedOnTrips
    ? `${escapeHTML(currentUser)}님의 최근 경로 ${data.basedOnTrips}개와 인기 장소를 참고했어요.`
    : '아직 기록이 없어서 인기 장소와 계절을 참고했어요. 경로를 만들수록 더 잘 맞춰져요.';
  const cards = data.routes.map((route, i) => `<article class="course-card ai">
    <div class="course-top">
      <span class="course-region">${regionLabel(route)}</span>
      <span class="course-badge">AI 추천</span>
    </div>
    <h3 class="course-title">${escapeHTML(route.title)}</h3>
    ${route.reason ? `<p class="course-reason">${escapeHTML(route.reason)}</p>` : ''}
    ${routeChainHtml(route.places)}
    <div class="course-foot">
      <span>${route.places.length}곳 · 모두 ${Math.max(1, Math.ceil(route.maxSpanKm || 0))}km 안</span>
      <button type="button" class="course-btn" onclick="useAiRoute(${i})">이 코스로 경로 만들기</button>
    </div>
  </article>`).join('');
  return `<p class="reco-meta">${basis}</p>
    <div class="course-list">${cards}</div>
    <div class="reco-actions">
      <span class="muted">Gemini(${escapeHTML(data.model || '')})가 ${escapeHTML(data.createdAt || '')}에 추천</span>
      <button type="button" class="course-btn ghost" onclick="renderAiReco(true)">다른 코스 추천받기</button>
    </div>`;
}

function useAiRoute(index) {
  const route = aiRecoData?.routes?.[index];
  if (route) loadRouteFromPlaces(route.places);
}

document.addEventListener('DOMContentLoaded', () => {
  initAccount();
  renderPopularSection();
});


// ─── 여행 일정표 / 왕복 / 길안내 / 내 여행 ───────────────────
function loadSetting(key, fallback) {
  try { const v = localStorage.getItem(key); return v === null ? fallback : JSON.parse(v); } catch (e) { return fallback; }
}
function saveSetting(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* 저장 불가 환경 */ }
}

let tripStartTime = loadSetting('hue_start_time', '09:00');
let roundTrip = loadSetting('hue_round_trip', false);
const stayMinutesByPlace = loadSetting('hue_stay_minutes', {});
const STAY_OPTIONS = [0, 15, 30, 45, 60, 90, 120, 180, 240];
const DEFAULT_STAY = 60;

function placeStayKey(place) {
  return `${Number(place.lat).toFixed(4)},${Number(place.lng).toFixed(4)}`;
}
function getStayMinutes(place) {
  const value = stayMinutesByPlace[placeStayKey(place)];
  return Number.isFinite(value) ? value : DEFAULT_STAY;
}
async function setStayMinutes(index, minutes) {
  const place = resultViewPlaces[index];
  if (!place) return;
  stayMinutesByPlace[placeStayKey(place)] = Number(minutes);
  saveSetting('hue_stay_minutes', stayMinutesByPlace);
  await rebuildDayPlan(); // 머무는 시간이 바뀌면 날짜 나누기도 다시
  renderCurrentView({ keepView: true });
}
function setTripStartTime(value) {
  if (!/^\d{2}:\d{2}$/.test(value || '')) return;
  tripStartTime = value;
  saveSetting('hue_start_time', value);
  renderCurrentView({ keepView: true, resultOnly: true });
}

// 출발 시각부터 이동 시간과 머무는 시간을 차례로 더해 각 장소의 도착/출발 시각을 구한다 (단위: 분)
function computeTimeline(ordered, segments, options = {}) {
  const [h, m] = String(tripStartTime || '09:00').split(':').map(Number);
  const startAt = (h || 0) * 60 + (m || 0);
  const arrive = [startAt];
  const depart = [startAt];
  const last = ordered.length - 1;
  for (let i = 1; i < ordered.length; i++) {
    arrive[i] = depart[i - 1] + (segments[i - 1]?.duration || 0);
    // 하루의 마지막 장소가 최종 도착지가 아니면(다음 날 이어감) 거기서 머무는 시간도 그날에 넣는다
    const stay = i === last && !options.endStay ? 0 : getStayMinutes(ordered[i]);
    depart[i] = arrive[i] + stay;
  }
  const endOfDay = new Set(options.endStay && last > 0 ? [last] : []);
  return { startAt, arrive, depart, endAt: depart[last] ?? startAt, endOfDay, dayBreaks: new Map() };
}

function formatClock(totalMinutes) {
  if (!Number.isFinite(totalMinutes)) return '';
  const rounded = Math.round(totalMinutes);
  const day = Math.floor(rounded / 1440);
  const minutesOfDay = ((rounded % 1440) + 1440) % 1440;
  const hh = String(Math.floor(minutesOfDay / 60)).padStart(2, '0');
  const mm = String(minutesOfDay % 60).padStart(2, '0');
  return `${hh}:${mm}${day > 0 ? ` <small>+${day}일</small>` : ''}`;
}

function stayLabel(minutes) {
  if (minutes === 0) return '들르기만';
  const h = Math.floor(minutes / 60), m = minutes % 60;
  return [h ? `${h}시간` : '', m ? `${m}분` : ''].filter(Boolean).join(' ') + ' 머무름';
}

function stepTimeHtml(i, ordered, timeline) {
  const isStart = i === 0;
  const isEnd = i === ordered.length - 1;
  if (isStart) return `<div class="step-time"><b>${formatClock(timeline.depart[0])}</b> 출발</div>`;
  if (timeline.endOfDay?.has(i)) {
    const stay = getStayMinutes(ordered[i]);
    const options = [...new Set([...STAY_OPTIONS, stay])].sort((a, b) => a - b)
      .map(v => `<option value="${v}"${v === stay ? ' selected' : ''}>${stayLabel(v)}</option>`).join('');
    return `<div class="step-time" onclick="event.stopPropagation()">
      <b>${formatClock(timeline.arrive[i])}</b> 도착
      <select class="stay-select" aria-label="${escapeAttr(ordered[i].originalName || '')}에서 머무는 시간" onchange="setStayMinutes(${i}, this.value)">${options}</select>
      <span class="step-time-dep">→ <b>${formatClock(timeline.depart[i])}</b> 하루 마무리</span>
    </div>`;
  }
  if (isEnd) return `<div class="step-time"><b>${formatClock(timeline.arrive[i])}</b> 도착</div>`;
  const stay = getStayMinutes(ordered[i]);
  const options = [...new Set([...STAY_OPTIONS, stay])].sort((a, b) => a - b)
    .map(v => `<option value="${v}"${v === stay ? ' selected' : ''}>${stayLabel(v)}</option>`).join('');
  return `<div class="step-time" onclick="event.stopPropagation()">
    <b>${formatClock(timeline.arrive[i])}</b> 도착
    <select class="stay-select" aria-label="${escapeAttr(ordered[i].originalName || '')}에서 머무는 시간" onchange="setStayMinutes(${i}, this.value)">${options}</select>
    <span class="step-time-dep">→ <b>${formatClock(timeline.depart[i])}</b> 출발</span>
  </div>`;
}

// 왕복: 도착지를 출발지와 같게
function copyStartToEnd() {
  const start = places[0];
  const end = places[places.length - 1];
  if (!start || !end || start === end) return;
  Object.assign(end, {
    value: start.value, lat: start.lat, lng: start.lng,
    addr: start.addr, name: start.name, countryCode: start.countryCode, placeId: start.placeId || ''
  });
  const input = document.querySelector(`input[data-id="${end.id}"]`);
  if (input) input.value = start.value;
}

function setRoundTrip(on) {
  roundTrip = !!on;
  saveSetting('hue_round_trip', roundTrip);
  document.querySelectorAll('[data-roundtrip-toggle]').forEach(input => { input.checked = roundTrip; });
  document.body.classList.toggle('roundtrip-on', roundTrip);
  if (roundTrip) {
    const first = startPlaces[0];
    startPlaces[startPlaces.length - 1] = { ...startPlaces[startPlaces.length - 1], value: first.value, place: first.place };
    if (places.length >= 2) copyStartToEnd();
  }
  renderStartPlaceList();
  if (document.getElementById('start-screen')?.classList.contains('hidden')) {
    renderPlaceList();
    if (routeOrderedPlaces.length) optimizeRoute();
  }
}

// 시작 화면에서 출발지를 입력하면 왕복일 때 도착지 칸도 같이 바뀌게
document.addEventListener('input', event => {
  if (!roundTrip || !event.target.classList?.contains('start-input')) return;
  const firstInput = document.getElementById(getStartInputId(0));
  const lastIndex = startPlaces.length - 1;
  const lastInput = document.getElementById(getStartInputId(lastIndex));
  if (event.target === firstInput && lastInput) {
    lastInput.value = firstInput.value;
    startPlaces[lastIndex].value = firstInput.value;
  }
});

// 전체 경로 길안내: 자동차·도보는 경유지 포함, 대중교통은 경유지를 지원하지 않아 구간별 링크만
// 국내 경로는 카카오맵(경유지 최대 5곳), 해외 경로는 구글 지도(경유지 최대 9곳)
function fullRouteNavigationUrl(ordered) {
  if (currentMode === 'transit' || ordered.length < 2) return '';
  const mids = ordered.slice(1, -1);
  if (ordered.every(p => isInKorea(p))) {
    return mids.length <= 5 ? kakaoMapDirectionsUrl(ordered, currentMode) : '';
  }
  return googleMapsDirectionsUrl(ordered[0], ordered[ordered.length - 1], currentMode, mids.slice(0, 9));
}

// 내 여행: 로그인한 사용자가 만들었던 경로를 다시 불러오기
async function renderMyTrips() {
  const body = document.getElementById('reco-body');
  if (!currentUser) {
    body.innerHTML = `<div class="reco-empty">
      <p><b>로그인하면 내가 만든 경로가 자동으로 저장돼요.</b></p>
      <button type="button" class="start-action reco-login-btn" onclick="closeRecoModal(); openAuthModal('login')">로그인하기</button>
    </div>`;
    return;
  }
  body.innerHTML = recoSkeleton('내 여행 기록을 불러오는 중이에요');
  try {
    const data = await apiJson('/api/my-trips');
    if (recoTab !== 'mine') return;
    myTripsData = data.trips || [];
    if (!myTripsData.length) {
      body.innerHTML = `<div class="reco-empty"><p>아직 저장된 여행이 없어요.</p><p class="muted">로그인한 상태로 경로를 만들면 여기에 쌓여요.</p></div>`;
      return;
    }
    body.innerHTML = `<p class="reco-meta">${escapeHTML(currentUser)}님이 만든 경로 ${myTripsData.length}개 (최근 순)</p>
      <div class="course-list">${myTripsData.map((trip, i) => `<article class="course-card">
        <div class="course-top">
          <span class="course-region">${escapeHTML(trip.region || '여행')}</span>
          <span class="course-stat muted-stat">${escapeHTML(formatTripDate(trip.at))} · ${escapeHTML(MODE_LABEL[trip.mode] || '')}</span>
        </div>
        ${routeChainHtml(trip.places)}
        <div class="course-foot">
          <span>${trip.places.length}곳</span>
          <button type="button" class="course-btn" onclick="useMyTrip(${i})">이 경로 다시 보기</button>
        </div>
      </article>`).join('')}</div>`;
  } catch (error) {
    body.innerHTML = `<div class="reco-empty"><p>${escapeHTML(error.message)}</p></div>`;
  }
}
let myTripsData = [];

function formatTripDate(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getMonth() + 1}월 ${date.getDate()}일 ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

function useMyTrip(index) {
  const trip = myTripsData[index];
  if (!trip) return;
  if (MODE_LABEL[trip.mode] && trip.mode !== currentMode) {
    currentMode = trip.mode;
    document.querySelectorAll('.t-tab, .start-mode').forEach(b => b.classList.toggle('active', b.dataset.mode === trip.mode));
  }
  loadRouteFromPlaces(trip.places);
}

document.addEventListener('DOMContentLoaded', () => {
  document.querySelectorAll('[data-roundtrip-toggle]').forEach(input => { input.checked = roundTrip; });
  document.body.classList.toggle('roundtrip-on', roundTrip);
});


// ─── 여러 날 나누기 ─────────────────────────────────────────
// 최적화된 방문 순서를 그대로 두고, 날짜별로 "이동 시간 + 머무는 시간"이 고르게 되도록 끊는다.
// 출발지는 숙소: 매일 숙소에서 출발하고, 마지막 날이 아니면 숙소로 돌아온다. 마지막 날은 도착지(왕복이면 숙소)에서 끝난다.
const DAY_COLORS = ['#2563EB', '#E11D48', '#059669', '#D97706', '#7C3AED', '#0891B2', '#DB2777'];
let tripDays = Number(loadSetting('hue_trip_days', 1)) || 1;

function dayColor(dayNumber) {
  return DAY_COLORS[(dayNumber - 1) % DAY_COLORS.length];
}

function maxTripDays() {
  return Math.max(1, Math.min(7, routeOrderedPlaces.length - 2));
}

function effectiveTripDays() {
  return Math.max(1, Math.min(tripDays, maxTripDays()));
}

function tripDayOptionsHtml() {
  const current = effectiveTripDays();
  let html = '';
  for (let d = 1; d <= maxTripDays(); d++) {
    html += `<option value="${d}"${d === current ? ' selected' : ''}>${d === 1 ? '하루' : `${d}일`}</option>`;
  }
  return html;
}

function estimateLegMinutes(from, to, mode) {
  const cached = segmentCache.get(segmentCacheKey(mode, from, to));
  return cached ? cached.duration : straightLineSegment(from, to, mode).duration;
}

// 연속된 구간을 k개로 나누되, 하루 시간의 제곱합이 가장 작게(= 가장 고르게) 나누는 동적 계획법
function partitionEvenly(count, days, costOf) {
  // costOf(a, b): a번째부터 b번째(포함) 항목을 하루에 묶을 때의 시간
  const INF = Infinity;
  const best = Array.from({ length: days + 1 }, () => new Array(count + 1).fill(INF));
  const prev = Array.from({ length: days + 1 }, () => new Array(count + 1).fill(-1));
  best[0][0] = 0;
  for (let k = 1; k <= days; k++) {
    for (let end = k; end <= count; end++) {
      for (let start = k - 1; start < end; start++) {
        if (best[k - 1][start] === INF) continue;
        const cost = costOf(start, end - 1);
        const value = best[k - 1][start] + cost * cost;
        if (value < best[k][end]) { best[k][end] = value; prev[k][end] = start; }
      }
    }
  }
  const groups = [];
  let end = count;
  for (let k = days; k >= 1; k--) {
    const start = prev[k][end];
    groups.unshift([start, end - 1]);
    end = start;
  }
  return groups;
}

async function rebuildDayPlan() {
  const token = ++dayPlanToken;
  const P = routeOrderedPlaces;
  const S = routeSegments;
  const days = effectiveTripDays();
  if (days <= 1 || P.length < 4 || S.length !== P.length - 1) {
    dayPlan = null;
    currentDayView = 0;
    return;
  }
  const n = P.length;
  const mode = currentMode;
  const stay = i => (i <= 0 || i >= n - 1 ? 0 : getStayMinutes(P[i]));
  let plan;

  // 출발지 = 숙소. 경유지(1..n-2)를 날짜별 묶음으로 나누고, 매일 숙소에서 출발한다.
  // 마지막 날이 아닌 날은 숙소로 돌아오고, 마지막 날은 도착지(왕복이면 숙소)에서 끝난다.
  const hotel = P[0];
  const lastStop = P[n - 1];
  const hotelBack = roundTrip ? lastStop : { ...hotel, type: 'end', returnToHotel: true };
  const outMin = i => (i === 1 ? S[0].duration : estimateLegMinutes(hotel, P[i], mode));
  const inMin = j => (j === n - 2 ? S[n - 2].duration : estimateLegMinutes(P[j], hotelBack, mode));
  const groups = partitionEvenly(n - 2, days, (a, b) => {
    const i = a + 1, j = b + 1;
    let total = outMin(i) + inMin(j);
    for (let x = i; x <= j; x++) total += stay(x) + (x < j ? S[x].duration : 0);
    return total;
  });
  plan = await Promise.all(groups.map(async ([a, b], k) => {
    const i = a + 1, j = b + 1;
    const isLast = k === groups.length - 1;
    const end = isLast ? lastStop : hotelBack;
    const [outLeg, inLeg] = await Promise.all([
      i === 1 ? S[0] : getSegment(hotel, P[i], mode, { silent: true }),
      j === n - 2 ? S[n - 2] : getSegment(P[j], end, mode, { silent: true })
    ]);
    const mid = [];
    for (let x = i; x <= j; x++) mid.push(x);
    return {
      places: [hotel, ...mid.map(x => P[x]), end],
      segments: [outLeg, ...S.slice(i, j), inLeg],
      globalIdx: [k === 0 ? 0 : null, ...mid, isLast ? n - 1 : null],
      endStay: false
    };
  }));

  if (token !== dayPlanToken || P !== routeOrderedPlaces) return; // 계산 중 경로가 바뀌었다
  dayPlan = { days: plan };
  if (currentDayView > plan.length) currentDayView = 0;
}

// 전체 보기에서 쓰는 시간표: 날짜마다 출발 시각부터 다시 계산해서 원래 순서 위치에 붙인다
function planTimeline() {
  const arrive = [], depart = [];
  const endOfDay = new Set();
  const dayBreaks = new Map();
  let totalMinutes = 0, startAt = 0, endAt = 0;
  dayPlan.days.forEach((day, k) => {
    const t = computeTimeline(day.places, day.segments, { endStay: day.endStay });
    totalMinutes += t.endAt - t.startAt;
    if (k === 0) startAt = t.startAt;
    endAt = t.endAt;
    const lastLocal = day.places.length - 1;
    day.globalIdx.forEach((g, local) => {
      if (g === null || g === undefined) return;
      if (local === 0 && k > 0) return; // 둘째 날부터의 숙소 출발 — 숙소 시간은 첫날 것으로 둔다
      arrive[g] = t.arrive[local];
      depart[g] = t.depart[local];
      if (local === lastLocal && day.endStay) endOfDay.add(g);
    });
    if (k < dayPlan.days.length - 1) {
      const lastWaypoint = day.globalIdx[lastLocal - 1]; // 그날 마지막 경유지 (다음 칸은 숙소 복귀)
      dayBreaks.set(lastWaypoint, { next: k + 1, endAt: t.endAt, nextStart: t.startAt });
    }
  });
  return { startAt, arrive, depart, endAt, endOfDay, dayBreaks, totalMinutes };
}

function dayTabsHtml() {
  if (!dayPlan) return '';
  const tabs = [`<button type="button" role="tab" class="day-tab${currentDayView === 0 ? ' is-active' : ''}" aria-selected="${currentDayView === 0}" onclick="showDay(0)">전체</button>`];
  dayPlan.days.forEach((_, k) => {
    const d = k + 1;
    tabs.push(`<button type="button" role="tab" class="day-tab${currentDayView === d ? ' is-active' : ''}" aria-selected="${currentDayView === d}" style="--day-color:${dayColor(d)}" onclick="showDay(${d})">${d}일차</button>`);
  });
  return `<div class="day-tabs" role="tablist" aria-label="날짜별 일정">${tabs.join('')}</div>`;
}

function daySummaryHtml() {
  return `<ol class="day-summary">${dayPlan.days.map((day, k) => {
    const t = computeTimeline(day.places, day.segments, { endStay: day.endStay });
    const move = day.segments.reduce((sum, s) => sum + (s.duration || 0), 0);
    const names = day.places.map(p => escapeHTML(p.originalName || p.name || '')).join(' → ');
    return `<li><button type="button" style="--day-color:${dayColor(k + 1)}" onclick="showDay(${k + 1})">
      <span class="day-summary-head"><b>${k + 1}일차</b> ${formatClock(t.startAt)}–${formatClock(t.endAt)}</span>
      <span class="day-summary-route">${names}</span>
      <span class="day-summary-meta">이동 ${formatTime(move)} · 장소 ${day.places.length - 2 + (day.endStay ? 1 : 0)}곳</span>
    </button></li>`;
  }).join('')}</ol>`;
}

async function setTripDays(value) {
  tripDays = Math.max(1, Math.min(7, Number(value) || 1));
  saveSetting('hue_trip_days', tripDays);
  const wasDayView = currentDayView > 0;
  currentDayView = 0;
  await rebuildDayPlan();
  revealSoftNext = true;
  renderCurrentView({ keepView: !wasDayView });
  showToast(dayPlan ? `${dayPlan.days.length}일 일정으로 나눴어요` : '하루 일정으로 합쳤어요');
}

function showDay(dayNumber) {
  if (!dayPlan && dayNumber) return;
  if (currentDayView === dayNumber) return;
  currentDayView = dayNumber;
  revealSoftNext = true;
  renderCurrentView();
  document.getElementById('route-result')?.scrollIntoView({ block: 'nearest', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
}

// 지금 고른 보기(전체 또는 n일차)로 목록과 지도를 다시 그린다
function renderCurrentView(options = {}) {
  const day = currentDayView && dayPlan ? dayPlan.days[currentDayView - 1] : null;
  if (!day) currentDayView = 0;
  const viewPlaces = day ? day.places : routeOrderedPlaces;
  const viewSegments = day ? day.segments : routeSegments;
  const sameMap = mapViewPlaces === viewPlaces;
  renderResult(viewPlaces, viewSegments, day ? { dayIndex: currentDayView, day } : {});
  if (options.resultOnly && sameMap) return;
  renderMap(viewPlaces, viewSegments, { keepState: true, keepView: !!options.keepView, reveal: !!options.reveal });
}


// ─── 경유지 순서 손으로 바꾸기 ──────────────────────────────
function manualOrderFor(coords) {
  if (!manualOrderKeys) return null;
  const keys = coords.map(placeStayKey);
  const n = keys.length;
  if (manualOrderKeys.length !== n || manualOrderKeys[0] !== keys[0] || manualOrderKeys[n - 1] !== keys[n - 1]) {
    manualOrderKeys = null; // 장소가 바뀌면 직접 정한 순서는 버린다
    return null;
  }
  const used = new Set([0, n - 1]);
  const order = [0];
  for (let k = 1; k < n - 1; k++) {
    const idx = keys.findIndex((key, i) => !used.has(i) && key === manualOrderKeys[k]);
    if (idx < 0) { manualOrderKeys = null; return null; }
    used.add(idx);
    order.push(idx);
  }
  order.push(n - 1);
  return order;
}

function manualOrderNoteHtml(segments) {
  const diff = optimalTotalMinutes === null ? null : Math.round(sumSegmentMinutes(segments) - optimalTotalMinutes);
  const diffText = diff === null ? '' : diff > 0 ? ` · 최적보다 이동 ${formatTime(diff)} 더 걸려요` : diff < 0 ? ` · 최적보다 ${formatTime(-diff)} 빨라요` : ' · 최적과 같은 시간이에요';
  return `<div class="manual-order-note">
    <span>직접 정한 순서${diffText}</span>
    <button type="button" onclick="resetManualOrder()">최적 순서로 되돌리기</button>
  </div>`;
}

function resetManualOrder() {
  manualOrderKeys = null;
  lastRouteSignature = '';
  optimizeRoute(true);
}

let pendingStepFlip = null; // 끌어서 놓은 순간의 카드 위치
async function applyManualOrder(from, to, focusAfter = false) {
  const n = routeOrderedPlaces.length;
  if (from === to || from < 1 || to < 1 || from > n - 2 || to > n - 2) return;
  const list = routeOrderedPlaces.slice();
  const [moved] = list.splice(from, 1);
  list.splice(to, 0, moved);
  const requestId = ++routeRequestId;
  const mode = currentMode;
  setLoading(true, '바꾼 순서로 경로 계산 중...');
  try {
    const segments = await Promise.all(list.slice(0, -1).map((place, i) => getSegment(place, list[i + 1], mode)));
    if (requestId !== routeRequestId || mode !== currentMode) return;
    manualOrderKeys = list.map(placeStayKey);
    routeOrderedPlaces = list;
    routeSegments = segments;
    currentDayView = 0;
    await rebuildDayPlan();
    if (requestId !== routeRequestId) return;
    const before = pendingStepFlip || captureStepRects();
    pendingStepFlip = null;
    renderCurrentView({ keepView: true, reveal: true });
    playStepFlip(before, `${placeStayKey(moved)}#n`);
    updateShareHash();
    computeModeComparison(list, segments);
    if (focusAfter) document.querySelector(`#route-result .step-item[data-order="${to}"] .drag-handle`)?.focus();
  } catch (e) {
    if (requestId === routeRequestId) showToast(e.message || '경로를 다시 계산하지 못했어요.');
    settleDraggedStep();
  } finally {
    if (requestId === routeRequestId) setLoading(false);
  }
}

// 계산이 실패하면 놓아 둔 카드를 원래 자리로 되돌린다
function settleDraggedStep() {
  pendingStepFlip = null;
  document.querySelectorAll('#route-result .step-item.is-settling').forEach(el => {
    el.classList.remove('is-settling');
    el.style.transition = 'transform .3s cubic-bezier(.2,.8,.2,1)';
    el.style.transform = '';
  });
}

function handleStepDragKey(event, index) {
  if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
  event.preventDefault();
  event.stopPropagation();
  applyManualOrder(index, index + (event.key === 'ArrowUp' ? -1 : 1), true);
}

function scrollParentOf(el) {
  for (let node = el.parentElement; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (/(auto|scroll)/.test(style.overflowY) && node.scrollHeight > node.clientHeight) return node;
  }
  return document.scrollingElement || document.documentElement;
}

function startStepDrag(event, index) {
  if (event.button !== undefined && event.button !== 0) return;
  event.preventDefault();
  event.stopPropagation();
  const handle = event.currentTarget;
  const item = handle.closest('.step-item');
  const list = item?.closest('.route-steps');
  if (!item || !list) return;
  const others = [...list.querySelectorAll('.step-item.is-draggable')].filter(el => el !== item);
  const scroller = scrollParentOf(list);
  const startY = event.clientY;
  const startScroll = scroller.scrollTop;
  const indicator = document.createElement('div');
  indicator.className = 'drop-indicator';
  list.appendChild(indicator);
  item.classList.add('is-dragging');
  document.body.classList.add('is-step-dragging');
  try { handle.setPointerCapture(event.pointerId); } catch (e) { /* 포인터 캡처 미지원 */ }

  let target = index;
  let lastY = startY;
  let autoScroll = 0;

  const place = () => {
    const dy = (lastY - startY) + (scroller.scrollTop - startScroll);
    item.style.transform = `translateY(${dy}px)`;
    // 끌고 있는 카드보다 중간선이 위에 있는 다른 경유지 개수 = 새 자리
    const before = others.filter(el => {
      const r = el.getBoundingClientRect();
      return r.top + r.height / 2 < lastY;
    });
    target = before.length + 1;
    const listRect = list.getBoundingClientRect();
    let y;
    if (before.length < others.length) y = others[before.length].getBoundingClientRect().top - listRect.top - 6;
    else {
      const ref = others[others.length - 1] || item;
      y = ref.getBoundingClientRect().bottom - listRect.top + 2;
    }
    indicator.style.top = `${y}px`;
    indicator.classList.toggle('is-hidden', target === index);
  };

  const tick = () => {
    if (!autoScroll) return;
    scroller.scrollTop += autoScroll;
    place();
    requestAnimationFrame(tick);
  };

  const onMove = e => {
    lastY = e.clientY;
    const r = scroller === document.documentElement || scroller === document.scrollingElement
      ? { top: 0, bottom: window.innerHeight } : scroller.getBoundingClientRect();
    const was = autoScroll;
    autoScroll = lastY < r.top + 48 ? -10 : lastY > r.bottom - 48 ? 10 : 0;
    if (autoScroll && !was) requestAnimationFrame(tick);
    place();
  };

  const finish = e => {
    autoScroll = 0;
    handle.removeEventListener('pointermove', onMove);
    handle.removeEventListener('pointerup', finish);
    handle.removeEventListener('pointercancel', finish);
    document.body.classList.remove('is-step-dragging');
    item.classList.remove('is-dragging');
    indicator.remove();
    if (e.type === 'pointerup' && target !== index) {
      // 놓은 자리에 카드를 그대로 두고, 새 목록이 그려지면 거기서 제자리로 미끄러져 들어간다
      pendingStepFlip = captureStepRects();
      item.classList.add('is-settling');
      applyManualOrder(index, target);
    } else {
      item.style.transition = 'transform .28s cubic-bezier(.2,.8,.2,1)';
      item.style.transform = '';
      setTimeout(() => { item.style.transition = ''; }, 300);
    }
  };

  handle.addEventListener('pointermove', onMove);
  handle.addEventListener('pointerup', finish);
  handle.addEventListener('pointercancel', finish);
  place();
}



// ─── 내가 만든 경로와 가장 비슷한 인기 코스 ─────────────────
// 많이 간 곳 분석으로 만든 인기 코스(/api/popular) 가운데, 지금 경로와 장소가 가장 많이 겹치고
// 위치도 가까운 코스를 찾는다. (장소 이름이 조금 달라도 250m 안이면 같은 곳으로 본다)
const SIMILAR_SAME_PLACE_KM = 0.25;
const SIMILAR_MAX_CENTER_KM = 25;
const SIMILAR_MIN_SCORE = 0.22;
let similarCourseResult = null;   // { signature, match }
let similarCourseToken = 0;

function similarCourseSlotHtml() {
  const cached = similarCourseResult && similarCourseResult.signature === similarSignature(routeOrderedPlaces)
    ? similarCourseResult.match : undefined;
  if (cached === undefined) return '<div id="similar-course" class="similar-course" hidden></div>';
  return `<div id="similar-course" class="similar-course"${cached ? '' : ' hidden'}>${cached ? similarCourseInnerHtml(cached) : ''}</div>`;
}

function similarSignature(list) {
  return list.map(p => `${p.lat.toFixed(4)},${p.lng.toFixed(4)}`).sort().join('|');
}

function kmBetween(a, b) {
  const toRad = d => d * Math.PI / 180;
  const dLat = toRad(b.lat - a.lat), dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}

function normalizedPlaceName(name) {
  return String(name || '').toLowerCase().replace(/[\s·\-_()]/g, '');
}

function uniqueRoutePlaces(list) {
  // 왕복이면 출발지와 도착지가 같은 곳이므로 한 번만 센다
  const result = [];
  list.forEach(p => {
    if (!result.some(q => kmBetween(p, q) < 0.05)) result.push(p);
  });
  return result;
}

function scoreCourse(mine, course) {
  const center = list => ({ lat: list.reduce((s, p) => s + p.lat, 0) / list.length, lng: list.reduce((s, p) => s + p.lng, 0) / list.length });
  if (kmBetween(center(mine), center(course.places)) > SIMILAR_MAX_CENTER_KM) return null;
  const used = new Set();
  const shared = []; // [내 장소 index, 코스 장소 index]
  let nearestSum = 0;
  mine.forEach((p, i) => {
    let best = -1, bestKm = Infinity;
    course.places.forEach((q, j) => {
      const km = kmBetween(p, q);
      if (km < bestKm) { bestKm = km; best = j; }
    });
    nearestSum += Math.min(bestKm, 10);
    const sameName = best >= 0 && normalizedPlaceName(p.originalName || p.name) === normalizedPlaceName(course.places[best].name) && bestKm < 2;
    if (best >= 0 && !used.has(best) && (bestKm <= SIMILAR_SAME_PLACE_KM || sameName)) {
      used.add(best);
      shared.push([i, best]);
    }
  });
  const union = mine.length + course.places.length - shared.length;
  const overlap = shared.length / Math.max(1, union);            // 겹치는 장소 비율 (자카드 유사도)
  const nearness = Math.exp(-(nearestSum / mine.length) / 2.5);  // 겹치지 않아도 같은 동네면 점수
  return {
    score: 0.65 * overlap + 0.35 * nearness,
    shared,
    sharedCourseIdx: new Set(shared.map(([, j]) => j)),
    extra: course.places.filter((_, j) => !used.has(j))
  };
}

function findSimilarCourse(list, data) {
  const mine = uniqueRoutePlaces(list);
  if (mine.length < 2) return null;
  let best = null;
  (data.routes || []).forEach((route, index) => {
    const result = scoreCourse(mine, route);
    if (result && (!best || result.score > best.score)) best = { ...result, route, index };
  });
  return best && best.score >= SIMILAR_MIN_SCORE ? best : null;
}

async function updateSimilarCourse(list) {
  const slot = document.getElementById('similar-course');
  if (!slot || !list.length) return;
  const signature = similarSignature(routeOrderedPlaces);
  if (similarCourseResult && similarCourseResult.signature === signature) return; // 이미 그려 둠
  const token = ++similarCourseToken;
  let match = null;
  try {
    const data = await loadPopular();
    match = findSimilarCourse(routeOrderedPlaces, data);
  } catch (e) {
    return; // 인기 코스를 못 불러오면 조용히 넘어감
  }
  if (token !== similarCourseToken) return;
  similarCourseResult = { signature, match };
  const current = document.getElementById('similar-course');
  if (!current) return;
  current.innerHTML = match ? similarCourseInnerHtml(match) : '';
  current.hidden = !match;
  if (match && !prefersReducedMotion()) {
    current.animate([{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }], { duration: 380, easing: 'cubic-bezier(.2,.8,.2,1)' });
  }
}

function similarCourseInnerHtml(match) {
  const percent = Math.round(match.score * 100);
  const route = match.route;
  const chips = route.places.map((p, j) => {
    const shared = match.sharedCourseIdx.has(j);
    return `<li class="${shared ? 'is-shared' : 'is-extra'}">${shared ? '<span class="sc-check" aria-hidden="true">✓</span>' : '<span class="sc-plus" aria-hidden="true">+</span>'}${escapeHTML(p.name)}</li>`;
  }).join('');
  const extraNames = match.extra.slice(0, 3).map(p => escapeHTML(p.name)).join(', ');
  const sharedCount = match.shared.length;
  return `<div class="sc-head">
      <span class="sc-label">비슷한 인기 코스</span>
      <span class="sc-score" title="겹치는 장소와 거리로 계산한 비슷한 정도">${percent}% 비슷해요</span>
    </div>
    <div class="sc-title">${escapeHTML(route.title)}</div>
    <div class="sc-meta">${regionLabel(route)} · ${route.similarTrips}개 여행과 비슷한 인기 코스</div>
    <ul class="sc-places" aria-label="코스 장소 (✓는 내 경로에도 있는 곳)">${chips}</ul>
    <p class="sc-note">${sharedCount ? `내 경로와 ${sharedCount}곳이 겹쳐요.` : '같은 동네의 인기 코스예요.'}${extraNames ? ` 사람들은 ${extraNames}도 함께 많이 들렀어요.` : ''}</p>
    <div class="sc-actions">
      ${match.extra.length ? `<button type="button" class="sc-btn primary" onclick="addSimilarCoursePlaces()">빠진 ${match.extra.length}곳 내 경로에 넣기</button>` : ''}
      <button type="button" class="sc-btn" onclick="usePopularRoute(${match.index})">이 코스로 바꾸기</button>
    </div>`;
}

// 인기 코스에만 있는 장소를 지금 경로의 경유지로 넣고 다시 최적화
function addSimilarCoursePlaces() {
  const match = similarCourseResult?.match;
  if (!match || !match.extra.length) return;
  const added = match.extra.map(p => ({
    id: idCounter++,
    type: 'mid',
    value: p.name,
    name: p.name,
    lat: p.lat,
    lng: p.lng,
    addr: p.addr || '',
    countryCode: route2country(match.route)
  }));
  // 비어 있는 경유지 칸은 정리하고 도착지 앞에 넣는다
  const kept = places.filter(p => p.type !== 'mid' || String(p.value || '').trim());
  const insertAt = kept.findIndex(p => p.type === 'end');
  kept.splice(insertAt < 0 ? kept.length : insertAt, 0, ...added);
  places = kept;
  manualOrderKeys = null;
  lastRouteSignature = '';
  renderPlaceList();
  showToast(`${added.map(p => p.name).join(', ')}을(를) 경유지로 넣었어요`);
  optimizeRoute();
}

function route2country(route) {
  return route.overseas ? (route.country || '') : 'kr';
}
