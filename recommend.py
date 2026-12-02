"""HUE 추천 기능 모듈.

- 여행 데이터(data/trips.json): AI가 만든 샘플 여행 + 로그인한 사용자가 실제로 검색한 여행
- 많이 가는 곳 분석 → 지역별 인기 추천 경로
- 회원가입/로그인 (비밀번호는 해시로만 저장)
- Gemini 로 개인 맞춤 AI 추천 경로

표준 라이브러리만 사용합니다.
"""
import hashlib
import hmac
import itertools
import json
import math
import os
import re
import secrets
import threading
import time
from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(BASE_DIR, "data")
TRIPS_PATH = os.path.join(DATA_DIR, "trips.json")
USERS_PATH = os.path.join(DATA_DIR, "users.json")
KST = timezone(timedelta(hours=9))
NAVER_LOCAL_SEARCH_URL = "https://openapi.naver.com/v1/search/local.json"
GOOGLE_PLACES_SEARCH_URL = "https://places.googleapis.com/v1/places:searchText"
# 샘플 데이터 형식이 바뀌면 숫자를 올린다. 서버가 켜질 때 저장된 버전이 낮으면 한 번만 새로 만든다.
SAMPLE_VERSION = 2
GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
# .env 의 GEMINI_MODEL 이 있으면 그것부터, 없거나 실패하면 아래 순서대로 시도
GEMINI_FALLBACK_MODELS = ["gemini-3.8-flash", "gemini-3.5-flash", "gemini-3.5-flash-lite", "gemini-flash-latest"]

_lock = threading.Lock()
_sessions = {}  # token -> (username, expires_at)
SESSION_TTL = 60 * 60 * 24 * 7
_ai_cache = {}  # username -> (time, payload)
AI_CACHE_TTL = 60 * 30


def env(name):
    return os.environ.get(name, "").strip()


# ─── 파일 저장/불러오기 ──────────────────────────────────────
def _read_json(path, default):
    if not os.path.exists(path):
        return default
    try:
        with open(path, encoding="utf-8") as file:
            return json.load(file)
    except (OSError, json.JSONDecodeError):
        return default


def _write_json(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    temp = path + ".tmp"
    with open(temp, "w", encoding="utf-8") as file:
        json.dump(data, file, ensure_ascii=False, indent=2)
    os.replace(temp, path)


def load_trips():
    return _read_json(TRIPS_PATH, {"trips": []}).get("trips", [])


def load_sample_version():
    return int(_read_json(TRIPS_PATH, {}).get("sampleVersion", 1) or 1)


def save_trips(trips, sample_version=None):
    version = sample_version if sample_version is not None else load_sample_version()
    _write_json(TRIPS_PATH, {
        "updatedAt": datetime.now(KST).isoformat(timespec="seconds"),
        "sampleVersion": version,
        "trips": trips,
    })


# ─── 거리 / 장소 이름 정리 ───────────────────────────────────
def haversine_km(a, b):
    r = 6371.0
    lat1, lng1, lat2, lng2 = map(math.radians, (a["lat"], a["lng"], b["lat"], b["lng"]))
    h = math.sin((lat2 - lat1) / 2) ** 2 + math.cos(lat1) * math.cos(lat2) * math.sin((lng2 - lng1) / 2) ** 2
    return 2 * r * math.asin(math.sqrt(h))


def clean_name(name):
    return re.sub(r"<[^>]+>", "", str(name or "")).strip()


def place_key(place):
    # 같은 장소가 조금 다른 이름으로 들어와도 묶이도록: 공백 제거 이름 + 좌표 약 100m 단위
    name = re.sub(r"\s+", "", clean_name(place.get("name")))
    return f"{name}@{round(place['lat'], 3)},{round(place['lng'], 3)}"


def valid_place(place):
    try:
        return bool(clean_name(place.get("name"))) and -90 <= float(place["lat"]) <= 90 and -180 <= float(place["lng"]) <= 180
    except (KeyError, TypeError, ValueError):
        return False


# ─── 지역 / 하루 이동 거리 기준 ──────────────────────────────
# 한 코스 안의 모든 장소는 서로 이 거리 이내여야 함 (하루에 대중교통·차로 무리 없이 도는 범위)
DAY_TRIP_MAX_KM = 10.0

# 해외 도시: 이름 → 나라 코드, 나라 이름, 도시 중심 좌표 (구글 장소 검색을 이 근처로 좁히는 데 사용)
OVERSEAS_REGIONS = {
    "도쿄": {"country": "jp", "countryName": "일본", "lat": 35.6812, "lng": 139.7671, "aliases": ["Tokyo", "東京", "도쿄도"]},
    "오사카": {"country": "jp", "countryName": "일본", "lat": 34.6937, "lng": 135.5023, "aliases": ["Osaka", "大阪", "오사카시", "오사카부"]},
    "교토": {"country": "jp", "countryName": "일본", "lat": 35.0116, "lng": 135.7681, "aliases": ["Kyoto", "京都", "교토시", "교토부"]},
    "후쿠오카": {"country": "jp", "countryName": "일본", "lat": 33.5902, "lng": 130.4017, "aliases": ["Fukuoka", "福岡", "후쿠오카시"]},
    "타이베이": {"country": "tw", "countryName": "대만", "lat": 25.0330, "lng": 121.5654, "aliases": ["Taipei", "台北", "타이페이"]},
    "홍콩": {"country": "hk", "countryName": "홍콩", "lat": 22.2988, "lng": 114.1722, "aliases": ["Hong Kong", "香港"]},
    "방콕": {"country": "th", "countryName": "태국", "lat": 13.7563, "lng": 100.5018, "aliases": ["Bangkok"]},
    "다낭": {"country": "vn", "countryName": "베트남", "lat": 16.0544, "lng": 108.2022, "aliases": ["Da Nang", "Danang"]},
    "싱가포르": {"country": "sg", "countryName": "싱가포르", "lat": 1.2903, "lng": 103.8520, "aliases": ["Singapore"]},
    "파리": {"country": "fr", "countryName": "프랑스", "lat": 48.8566, "lng": 2.3522, "aliases": ["Paris"]},
    "런던": {"country": "gb", "countryName": "영국", "lat": 51.5074, "lng": -0.1278, "aliases": ["London"]},
    "로마": {"country": "it", "countryName": "이탈리아", "lat": 41.9028, "lng": 12.4964, "aliases": ["Rome", "Roma"]},
    "바르셀로나": {"country": "es", "countryName": "스페인", "lat": 41.3874, "lng": 2.1686, "aliases": ["Barcelona"]},
    "뉴욕": {"country": "us", "countryName": "미국", "lat": 40.7484, "lng": -73.9857, "aliases": ["New York", "NYC", "뉴욕시"]},
}
OVERSEAS_MAX_KM_FROM_CENTER = 45.0  # 구글 검색 결과가 도시 중심에서 이보다 멀면 다른 곳으로 보고 버린다


def is_overseas_region(region):
    return normalize_region(region) in OVERSEAS_REGIONS


def region_country(region):
    info = OVERSEAS_REGIONS.get(normalize_region(region))
    return (info["country"], info["countryName"]) if info else ("kr", "대한민국")


# 지역 이름 → 주소에 들어가는 낱말 (네이버 주소로 실제 지역을 확인할 때 사용)
REGION_ADDRESS_KEYS = {
    "서울": ["서울"], "부산": ["부산"], "제주": ["제주"], "경주": ["경주"], "강릉": ["강릉"],
    "전주": ["전주"], "여수": ["여수"], "인천": ["인천"], "대구": ["대구"], "속초": ["속초"],
    "대전": ["대전"], "광주": ["광주광역시"], "울산": ["울산"], "수원": ["수원"], "춘천": ["춘천"],
    "통영": ["통영"], "안동": ["안동"], "포항": ["포항"], "목포": ["목포"], "가평": ["가평"],
    "양양": ["양양"], "남해": ["남해"], "거제": ["거제"], "군산": ["군산"], "순천": ["순천"],
}
REGION_ALIASES = {
    "서울특별시": "서울", "부산광역시": "부산", "제주도": "제주", "제주특별자치도": "제주", "서귀포": "제주",
    "제주시": "제주", "인천광역시": "인천", "대구광역시": "대구", "대전광역시": "대전", "광주광역시": "광주",
    "울산광역시": "울산", "경주시": "경주", "강릉시": "강릉", "전주시": "전주", "여수시": "여수", "속초시": "속초",
}


def normalize_region(name):
    raw = clean_name(name)
    name = raw.replace(" ", "")
    for region, info in OVERSEAS_REGIONS.items():
        if name.startswith(region) or any(raw.lower().startswith(a.lower()) or name.lower() == a.lower().replace(" ", "") for a in info["aliases"]):
            return region
    if name in REGION_ALIASES:
        return REGION_ALIASES[name]
    for region in REGION_ADDRESS_KEYS:
        if name.startswith(region):
            return region
    return name or "기타"


def region_from_address(addr):
    addr = addr or ""
    first = addr.split(" ")[0] if addr else ""
    # 시·군 단위 지역(경주, 강릉 등)을 광역 단위(경북, 강원)보다 먼저 확인
    for region, keys in REGION_ADDRESS_KEYS.items():
        if region in ("서울", "부산", "인천", "대구", "대전", "광주", "울산", "제주"):
            continue
        if any(f" {key}" in f" {addr}" for key in keys):
            return region
    for region, keys in REGION_ADDRESS_KEYS.items():
        if any(first.startswith(key) for key in keys):
            return region
    return ""


def area_from_address(addr):
    """주소의 두 번째 낱말(구·시·군)을 세부 지역으로 사용. 예: '서울특별시 종로구 ...' → '종로구'"""
    parts = (addr or "").split()
    return parts[1] if len(parts) > 1 and parts[1].endswith(("구", "시", "군")) else ""


def max_span_km(places):
    return max((haversine_km(a, b) for a, b in itertools.combinations(places, 2)), default=0.0)


def compact_subset(places, max_km=DAY_TRIP_MAX_KM):
    """서로 max_km 이내인 장소만 남긴다. 이웃이 가장 많은 장소를 중심으로 가까운 순서대로 채운다."""
    if len(places) <= 1:
        return list(places)
    center = max(places, key=lambda p: (sum(haversine_km(p, q) <= max_km for q in places), -sum(haversine_km(p, q) for q in places)))
    chosen = [center]
    for place in sorted(places, key=lambda q: haversine_km(center, q)):
        if place is center:
            continue
        if all(haversine_km(place, c) <= max_km for c in chosen):
            chosen.append(place)
    order = {id(p): i for i, p in enumerate(places)}
    return sorted(chosen, key=lambda p: order[id(p)])


# ─── 네이버 검색으로 장소 좌표 찾기 ──────────────────────────
def naver_geocode(query, ssl_context, region_hint=""):
    """장소 이름으로 좌표를 찾는다. region_hint 가 있으면 주소가 그 지역인 결과만 받는다
    (예: '중앙시장'을 부산 여행에서 찾을 때 다른 도시의 중앙시장이 잡히지 않게)."""
    client_id, client_secret = env("NAVER_CLIENT_ID"), env("NAVER_CLIENT_SECRET")
    if not client_id or not client_secret:
        raise RuntimeError("NAVER_CLIENT_ID / NAVER_CLIENT_SECRET 이 .env 에 없습니다.")
    region = normalize_region(region_hint) if region_hint else ""
    keys = REGION_ADDRESS_KEYS.get(region, [region] if region else [])
    for text in ([f"{region} {query}".strip(), query] if region else [query]):
        params = urlencode({"query": text, "display": 5, "sort": "random"})
        request = Request(
            f"{NAVER_LOCAL_SEARCH_URL}?{params}",
            headers={"X-Naver-Client-Id": client_id, "X-Naver-Client-Secret": client_secret},
        )
        with urlopen(request, timeout=6, context=ssl_context) as response:
            items = json.loads(response.read().decode("utf-8")).get("items", [])
        for item in items:
            addr = clean_name(item.get("roadAddress") or item.get("address"))
            if keys and not any(key in addr for key in keys):
                continue  # 다른 지역의 같은 이름 장소
            try:
                lat, lng = int(item["mapy"]) / 1e7, int(item["mapx"]) / 1e7
            except (KeyError, ValueError):
                continue
            return {"name": clean_name(item.get("title")) or query, "lat": lat, "lng": lng, "addr": addr}
    return None


def google_geocode(query, ssl_context, region, search_text=""):
    """해외 장소를 구글 Places API (New) 텍스트 검색으로 찾는다.
    도시 중심 근처로 검색을 좁히고, 나라가 다르거나 도시에서 너무 먼 결과는 버린다."""
    key = env("GOOGLE_MAPS_API_KEY")
    if not key:
        raise RuntimeError("GOOGLE_MAPS_API_KEY 가 .env 에 없습니다.")
    info = OVERSEAS_REGIONS[normalize_region(region)]
    center = {"lat": info["lat"], "lng": info["lng"]}
    texts = [t for t in dict.fromkeys([search_text.strip(), f"{region} {query}".strip(), query]) if t]
    for text in texts:
        body = json.dumps({
            "textQuery": text,
            "languageCode": "ko",
            "pageSize": 3,
            "locationBias": {"circle": {"center": {"latitude": center["lat"], "longitude": center["lng"]}, "radius": 40000.0}},
        }).encode("utf-8")
        request = Request(
            GOOGLE_PLACES_SEARCH_URL,
            data=body,
            headers={
                "Content-Type": "application/json",
                "X-Goog-Api-Key": key,
                "X-Goog-FieldMask": "places.displayName,places.formattedAddress,places.location,places.addressComponents",
            },
            method="POST",
        )
        with urlopen(request, timeout=8, context=ssl_context) as response:
            found = json.loads(response.read().decode("utf-8")).get("places", [])
        for place in found:
            location = place.get("location") or {}
            if "latitude" not in location:
                continue
            item = {"lat": float(location["latitude"]), "lng": float(location["longitude"])}
            components = place.get("addressComponents") or []

            def component(kind):
                return next((c.get("longText", "") for c in components if kind in (c.get("types") or [])), "")

            country = next((c.get("shortText", "") for c in components if "country" in (c.get("types") or [])), "").lower()
            if country and country != info["country"]:
                continue
            if haversine_km(center, item) > OVERSEAS_MAX_KM_FROM_CENTER:
                continue
            area = component("sublocality_level_1") or component("sublocality") or component("locality")
            if normalize_region(area) == normalize_region(region):
                area = ""  # '파리' 처럼 도시 이름 자체면 세부 지역으로 쓰지 않음
            return {
                "name": clean_name(query) or (place.get("displayName") or {}).get("text") or text,
                "lat": item["lat"], "lng": item["lng"],
                "addr": place.get("formattedAddress", ""),
                "area": area,
                "country": info["country"],
            }
    return None


def geocode_place(name, ssl_context, region, search_text=""):
    """국내는 네이버, 해외는 구글로 장소 좌표를 찾는다."""
    if is_overseas_region(region):
        return google_geocode(name, ssl_context, region, search_text)
    place = naver_geocode(name, ssl_context, region_hint=region)
    if place:
        place["country"] = "kr"
    return place


# ─── 많이 가는 곳 분석 → 인기 추천 경로 ──────────────────────
def best_open_order(places):
    """출발/도착을 정하지 않은 열린 경로에서 직선거리 합이 가장 짧은 순서 (장소 6개 이하 전수 탐색)."""
    if len(places) <= 2:
        return places
    best, best_cost = None, float("inf")
    for perm in itertools.permutations(range(len(places))):
        if perm[0] > perm[-1]:
            continue  # 뒤집은 순서는 같은 경로
        cost = sum(haversine_km(places[perm[i]], places[perm[i + 1]]) for i in range(len(perm) - 1))
        if cost < best_cost:
            best, best_cost = perm, cost
    return [places[i] for i in best]


def analyze(trips=None, max_routes=48):
    trips = trips if trips is not None else load_trips()
    info = {}  # key -> 대표 장소 정보
    visits = Counter()  # 장소별 방문 여행 수
    pairs = Counter()  # 두 장소를 같은 여행에서 함께 간 횟수
    region_of = defaultdict(Counter)
    trip_sets = []

    for trip in trips:
        keys = []
        for place in trip.get("places", []):
            if not valid_place(place):
                continue
            key = place_key(place)
            if key not in info:
                info[key] = {"name": clean_name(place["name"]), "lat": float(place["lat"]), "lng": float(place["lng"]), "addr": place.get("addr", "")}
                info[key]["area"] = clean_name(place.get("area")) or area_from_address(info[key]["addr"])
            if key not in keys:
                keys.append(key)
        if not keys:
            continue
        trip_sets.append(set(keys))
        for key in keys:
            visits[key] += 1
            # 실제 주소로 지역을 정하고, 주소가 없을 때만 여행에 붙은 지역 이름을 사용
            # 해외는 여행에 붙은 도시 이름을 그대로 쓴다 (외국 주소는 국내 지역 판별에 맞지 않음)
            trip_region = normalize_region(trip.get("region"))
            if is_overseas_region(trip_region):
                region_of[key][trip_region] += 1
            else:
                region_of[key][region_from_address(info[key]["addr"]) or trip_region] += 1
        for a, b in itertools.combinations(sorted(keys), 2):
            pairs[(a, b)] += 1

    def together(a, b):
        return pairs[(a, b) if a < b else (b, a)]

    def region(key):
        return region_of[key].most_common(1)[0][0] if region_of[key] else "기타"

    top_places = [
        {**info[key], "visits": count, "region": region(key), "overseas": is_overseas_region(region(key))}
        for key, count in visits.most_common(12)
    ]

    # 지역별로 가장 인기 있는 장소에서 시작해, 함께 많이 가는 장소를 붙여 가며 코스를 만든다
    by_region = defaultdict(list)
    for key in visits:
        by_region[region(key)].append(key)
    # 해외 여행 앱이라 해외 도시를 먼저, 그 안에서는 많이 간 순서
    region_order = sorted(by_region, key=lambda r: (not is_overseas_region(r), -sum(visits[k] for k in by_region[r])))

    routes = []
    used_seeds = set()
    for reg in region_order:
        candidates = sorted(by_region[reg], key=lambda k: -visits[k])
        region_routes = 0
        for seed in candidates[:8]:
            if region_routes >= 3:
                break
            if seed in used_seeds or visits[seed] < 2:
                continue
            route = [seed]
            while len(route) < 5:
                best, best_score = None, 0
                for cand in candidates:
                    # 코스 안 모든 장소와 하루 이동 거리 이내여야 함
                    if cand in route or any(haversine_km(info[cand], info[k]) > DAY_TRIP_MAX_KM for k in route):
                        continue
                    score = sum(together(cand, k) for k in route) * 2 + visits[cand] * 0.3
                    if score > best_score and sum(together(cand, k) for k in route) > 0:
                        best, best_score = cand, score
                if not best:
                    break
                route.append(best)
            if len(route) < 3:
                continue
            route_set = set(route)
            if any(len(route_set & set(r["keys"])) >= 3 for r in routes):
                continue  # 이미 만든 코스와 거의 같음
            used_seeds.add(seed)
            similar = sum(1 for s in trip_sets if len(s & route_set) >= 2)
            ordered = best_open_order([{**info[k], "key": k, "visits": visits[k]} for k in route])
            total_km = sum(haversine_km(ordered[i], ordered[i + 1]) for i in range(len(ordered) - 1))
            top_two = sorted(route, key=lambda k: -visits[k])[:2]
            areas = Counter(info[k]["area"] for k in route if info[k]["area"])
            country, country_name = region_country(reg)
            routes.append({
                "keys": route,
                "region": reg,
                "country": country,
                "countryName": country_name,
                "overseas": is_overseas_region(reg),
                "area": areas.most_common(1)[0][0] if areas else "",
                "maxSpanKm": round(max_span_km([info[k] for k in route]), 1),
                "title": " · ".join(info[k]["name"] for k in top_two) + " 코스",
                "places": [{k: p[k] for k in ("name", "lat", "lng", "addr", "visits")} for p in ordered],

                "similarTrips": similar,
                "distanceKm": round(total_km, 1),
            })
            region_routes += 1
            if len(routes) >= max_routes:
                break
        if len(routes) >= max_routes:
            break

    routes.sort(key=lambda r: (not r["overseas"], -r["similarTrips"]))
    for i, route in enumerate(routes):
        route.pop("keys", None)
        route["id"] = f"popular-{i + 1}"

    sources = Counter(t.get("source", "ai-sample") for t in trips)
    region_counts = Counter(r["region"] for r in routes)
    regions = sorted(region_counts.items(), key=lambda item: (not is_overseas_region(item[0]), -item[1]))
    return {
        "regions": [
            {"name": name, "routes": count, "overseas": is_overseas_region(name), "countryName": region_country(name)[1]}
            for name, count in regions
        ],
        "overseasRoutes": sum(1 for r in routes if r["overseas"]),
        "dayTripMaxKm": DAY_TRIP_MAX_KM,
        "tripCount": len(trip_sets),
        "sampleTrips": sources.get("ai-sample", 0),
        "userTrips": sources.get("user", 0),
        "topPlaces": top_places,
        "routes": routes,
    }


# ─── 회원가입 / 로그인 ───────────────────────────────────────
USERNAME_RE = re.compile(r"^[A-Za-z0-9가-힣_]{2,20}$")


def _hash_password(password, salt):
    return hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, 200_000).hex()


def _load_users():
    return _read_json(USERS_PATH, {"users": {}}).get("users", {})


def _save_users(users):
    _write_json(USERS_PATH, {"users": users})


def register(username, password):
    username = (username or "").strip()
    if not USERNAME_RE.match(username):
        raise ValueError("아이디는 한글·영문·숫자·_ 로 2~20자여야 해요.")
    if len(password or "") < 6:
        raise ValueError("비밀번호는 6자 이상이어야 해요.")
    with _lock:
        users = _load_users()
        if username in users:
            raise ValueError("이미 있는 아이디예요.")
        salt = secrets.token_bytes(16)
        users[username] = {
            "salt": salt.hex(),
            "hash": _hash_password(password, salt),
            "createdAt": datetime.now(KST).isoformat(timespec="seconds"),
            "trips": [],
        }
        _save_users(users)
    return create_session(username)


def login(username, password):
    users = _load_users()
    user = users.get((username or "").strip())
    if not user or not hmac.compare_digest(user["hash"], _hash_password(password or "", bytes.fromhex(user["salt"]))):
        raise ValueError("아이디 또는 비밀번호가 맞지 않아요.")
    return create_session(username.strip())


def create_session(username):
    token = secrets.token_urlsafe(32)
    _sessions[token] = (username, time.time() + SESSION_TTL)
    return token


def session_user(token):
    item = _sessions.get(token or "")
    if not item:
        return None
    username, expires = item
    if expires < time.time():
        _sessions.pop(token, None)
        return None
    return username


def logout(token):
    _sessions.pop(token or "", None)


def user_trips(username):
    return _load_users().get(username, {}).get("trips", [])


def record_trip(username, places, mode):
    """로그인한 사용자가 경로를 만들면 개인 기록과 전체 분석 데이터에 모두 저장한다."""
    places = [
        {"name": clean_name(p.get("name")), "lat": float(p["lat"]), "lng": float(p["lng"]), "addr": str(p.get("addr") or "")}
        for p in places if valid_place(p)
    ][:12]
    if len(places) < 2:
        raise ValueError("장소가 2곳 이상 필요해요.")
    now = datetime.now(KST).isoformat(timespec="seconds")
    overseas = nearest_overseas_region(places)
    from_addr = Counter(r for r in (region_from_address(p["addr"]) for p in places) if r)
    region = overseas or (from_addr.most_common(1)[0][0] if from_addr else guess_region(places))
    with _lock:
        users = _load_users()
        if username not in users:
            raise ValueError("사용자를 찾을 수 없어요.")
        history = users[username].setdefault("trips", [])
        signature = [place_key(p) for p in places]
        if history and [place_key(p) for p in history[-1]["places"]] == signature:
            return False  # 같은 경로를 연달아 저장하지 않음
        history.append({"places": places, "mode": mode, "region": region, "at": now})
        users[username]["trips"] = history[-50:]
        _save_users(users)

        trips = load_trips()
        trips.append({"id": f"user-{secrets.token_hex(4)}", "source": "user", "region": region, "places": places, "at": now})
        save_trips(trips)
    _ai_cache.pop(username, None)  # 기록이 바뀌었으니 AI 추천도 새로
    return True


def nearest_overseas_region(places):
    """장소들이 해외 도시 근처면 그 도시 이름 (예: 파리 장소들 → '파리')."""
    votes = Counter()
    for place in places:
        name, info = min(OVERSEAS_REGIONS.items(), key=lambda item: haversine_km(place, item[1]))
        if haversine_km(place, info) <= OVERSEAS_MAX_KM_FROM_CENTER:
            votes[name] += 1
    if votes and votes.most_common(1)[0][1] * 2 >= len(places):
        return votes.most_common(1)[0][0]
    return ""


def guess_region(places):
    """여행 데이터 안에서 가장 가까운 장소의 지역 이름을 빌려 온다."""
    known = []
    for trip in load_trips():
        if trip.get("source") == "ai-sample":
            known.extend((p, trip.get("region")) for p in trip.get("places", []) if valid_place(p))
    if not known:
        return "기타"
    votes = Counter()
    for place in places:
        nearest = min(known, key=lambda item: haversine_km(place, item[0]))
        if haversine_km(place, nearest[0]) < 30:
            votes[nearest[1]] += 1
    return votes.most_common(1)[0][0] if votes else "기타"


# ─── Gemini ──────────────────────────────────────────────────
def gemini_json(prompt, ssl_context, temperature=0.9, timeout=25):
    """Gemini 에 JSON 형식 답을 요청한다. 모델이 없으면(404) 다음 모델로 넘어간다."""
    key = env("GEMINI_API_KEY")
    if not key:
        raise RuntimeError("GEMINI_API_KEY 가 .env 에 없습니다.")
    models = [m for m in [env("GEMINI_MODEL")] + GEMINI_FALLBACK_MODELS if m]
    body = json.dumps({
        "contents": [{"role": "user", "parts": [{"text": prompt}]}],
        "generationConfig": {"temperature": temperature, "responseMimeType": "application/json"},
    }).encode("utf-8")
    last_error = None
    for model in dict.fromkeys(models):
        request = Request(
            GEMINI_URL.format(model=model),
            data=body,
            headers={"Content-Type": "application/json", "x-goog-api-key": key},
            method="POST",
        )
        try:
            with urlopen(request, timeout=timeout, context=ssl_context) as response:
                payload = json.loads(response.read().decode("utf-8"))
        except HTTPError as error:
            detail = error.read().decode("utf-8", errors="replace")[:300]
            last_error = f"{model}: HTTP {error.code} {detail}"
            if error.code in (401, 403) or "API_KEY_INVALID" in detail:
                raise RuntimeError("Gemini API 키가 올바르지 않아요. .env 의 GEMINI_API_KEY 를 확인해 주세요.")
            continue  # 모델이 없음(404)·바쁨(429/503) 등 → 다음 모델로
        except (URLError, OSError) as error:  # TimeoutError 도 OSError 의 한 종류
            if "timed out" in str(error).lower() or isinstance(error, TimeoutError):
                last_error = f"{model}: 응답 시간 초과"
                continue  # 느린 모델이면 더 가벼운 다음 모델로
            raise RuntimeError(f"Gemini 연결 실패: {error}")
        try:
            text = payload["candidates"][0]["content"]["parts"][0]["text"]
        except (KeyError, IndexError):
            last_error = f"{model}: 빈 응답"
            continue
        text = text.strip()
        if text.startswith("```"):
            text = re.sub(r"^```(?:json)?|```$", "", text, flags=re.M).strip()
        return json.loads(text), model
    raise RuntimeError(f"사용할 수 있는 Gemini 모델을 찾지 못했어요. ({last_error})")


def route_area(places):
    areas = Counter(a for a in (p.get("area") or area_from_address(p.get("addr")) for p in places) if a)
    return areas.most_common(1)[0][0] if areas else ""


def place_names(entry):
    """Gemini 가 준 장소 항목 → (보여줄 한국어 이름, 검색에 쓸 영어/현지 이름)."""
    if isinstance(entry, dict):
        ko = clean_name(entry.get("ko") or entry.get("name") or entry.get("en"))
        return ko, clean_name(entry.get("en"))
    text = clean_name(entry)
    match = re.match(r"^(.*?)\s*\((.+)\)$", text)  # '센소지 (Senso-ji)' 형식
    return (match.group(1).strip(), match.group(2).strip()) if match else (text, "")


def ai_recommend(username, ssl_context, force=False):
    cached = _ai_cache.get(username)
    if cached and not force and time.time() - cached[0] < AI_CACHE_TTL:
        return cached[1]

    history = user_trips(username)[-8:]
    stats = analyze()
    history_text = "\n".join(
        f"- {t.get('region', '')}: " + " → ".join(p["name"] for p in t["places"]) for t in history
    ) or "- (아직 기록 없음)"
    popular_text = ", ".join(f"{p['name']}({p['region']}, {p['visits']}회)" for p in stats["topPlaces"][:10]) or "(데이터 없음)"
    month = datetime.now(KST).month

    cities = ", ".join(OVERSEAS_REGIONS)
    prompt = f"""너는 한국인 여행자를 위한 해외여행 동선 추천 전문가야.
사용자 '{username}'에게 맞춤 여행 경로 2개를 추천해줘.

[이 사용자가 최근 만든 경로]
{history_text}

[HUE 사용자들이 많이 가는 장소]
{popular_text}

[조건]
- 지금은 {month}월이야. 계절에 맞는 장소를 골라.
- 도시는 반드시 다음 해외 도시 중에서 골라: {cities}
- 경로 1개는 사용자가 자주 가는 도시나 취향과 비슷하게, 1개는 아직 안 가 본 새로운 도시로.
- 각 경로는 하루에 돌 수 있어야 해. 같은 도시, 가능하면 같은 동네 안에서 3~5곳을 고르고, 모든 장소가 서로 {int(DAY_TRIP_MAX_KM)}km 이내여야 해.
- 장소는 실제로 존재하고 구글 지도에서 검색되는 곳만. ko 에는 한국어 이름, en 에는 영어 또는 현지 공식 이름.
- reason 은 왜 이 사용자에게 추천하는지 한두 문장, 존댓말.

[출력: 아래 JSON 형식만]
{{"routes": [{{"title": "짧은 코스 이름", "region": "도시명", "reason": "추천 이유", "places": [{{"ko": "한국어 장소명", "en": "English name"}}]}}]}}"""

    data, model = gemini_json(prompt, ssl_context, temperature=0.8)
    routes = []
    for raw in (data.get("routes") or [])[:2]:
        region = normalize_region(raw.get("region"))
        resolved = []
        for entry in (raw.get("places") or [])[:5]:
            name, search = place_names(entry)
            try:
                place = geocode_place(name, ssl_context, region, search)
            except (HTTPError, URLError, TimeoutError, RuntimeError):
                place = None
            if place and all(haversine_km(place, other) > 0.05 for other in resolved):
                resolved.append(place)
        # 하루에 돌 수 없는 먼 장소는 제외 (모든 장소가 서로 DAY_TRIP_MAX_KM 이내)
        resolved = compact_subset(resolved)
        if len(resolved) >= 2:
            country, country_name = region_country(region)
            routes.append({
                "id": f"ai-{len(routes) + 1}",
                "country": country,
                "countryName": country_name,
                "overseas": is_overseas_region(region),
                "title": clean_name(raw.get("title")) or f"{region} 추천 코스",
                "region": region,
                "reason": clean_name(raw.get("reason")),
                "area": route_area(resolved),
                "maxSpanKm": round(max_span_km(resolved), 1),
                "places": best_open_order(resolved),
            })
    if not routes:
        raise RuntimeError("AI가 추천한 장소의 위치를 찾지 못했어요. 잠시 후 다시 시도해 주세요.")
    payload = {"routes": routes, "model": model, "basedOnTrips": len(history), "createdAt": datetime.now(KST).strftime("%H:%M")}
    _ai_cache[username] = (time.time(), payload)
    return payload
