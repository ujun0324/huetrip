import json
import math
import os
import re
import ssl
import threading
import time
from datetime import datetime, timedelta, timezone
from functools import partial
from concurrent.futures import ThreadPoolExecutor, TimeoutError as FutureTimeoutError
from html import unescape
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlencode, urlparse
from urllib.request import Request, urlopen


BASE_DIR = os.path.dirname(os.path.abspath(__file__))


def load_env_file(path=os.path.join(BASE_DIR, ".env")):
    """.env 파일(KEY=VALUE 형식)을 읽어 os.environ 에 넣는다.
    이미 터미널에서 export 한 환경변수가 있으면 그 값을 우선한다."""
    if not os.path.exists(path):
        print("[경고] .env 파일이 없습니다. API 키를 .env 에 넣어주세요.")
        return
    with open(path, encoding="utf-8") as env_file:
        for raw in env_file:
            line = raw.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, value = line.split("=", 1)
            key = key.strip()
            value = value.strip().strip('"').strip("'")
            if key and key not in os.environ:
                os.environ[key] = value


load_env_file()


def env(name):
    return os.environ.get(name, "").strip()


def build_ssl_context():
    """인증서 검증을 켠 SSL 설정. certifi 가 설치돼 있으면 그 인증서 묶음을 쓴다."""
    try:
        import certifi  # conda/anaconda 에는 보통 설치돼 있음

        return ssl.create_default_context(cafile=certifi.where())
    except ImportError:
        return ssl.create_default_context()


SSL_CONTEXT = build_ssl_context()
import recommend  # noqa: E402  (추천/로그인 모듈, .env 를 읽은 뒤에 불러옴)
SESSION_COOKIE = "hue_session"
KST = timezone(timedelta(hours=9))

NAVER_LOCAL_SEARCH_URL = "https://openapi.naver.com/v1/search/local.json"
NAVER_DIRECTIONS_URL = "https://maps.apigw.ntruss.com/map-direction/v1/driving"
OSM_SEARCH_URL = "https://nominatim.openstreetmap.org/search"
KAKAO_TRANSIT_URL = "https://dapi.kakao.com/v2/routing/publictraffic"
KAKAO_WALK_URL = "https://dapi.kakao.com/v2/routing/walk"
GOOGLE_ROUTES_URL = "https://routes.googleapis.com/directions/v2:computeRoutes"
GOOGLE_PLACES_SEARCH_URL = "https://places.googleapis.com/v1/places:searchText"
google_places_warning = {"shown": False}
GOOGLE_MODES = {"car": "DRIVE", "transit": "TRANSIT", "walk": "WALK"}
GOOGLE_RAIL_TYPES = {"SUBWAY", "METRO_RAIL", "HEAVY_RAIL", "COMMUTER_TRAIN", "RAIL", "HIGH_SPEED_TRAIN",
                     "LONG_DISTANCE_TRAIN", "MONORAIL", "TRAM", "FUNICULAR"}
ROUTE_CACHE_TTL = 600  # 같은 구간은 10분 동안 다시 호출하지 않음 (무료 한도 절약)

# 웹으로 공개해도 되는 파일만 허용 (.env, .py, 백업 등은 차단)
PUBLIC_FILES = {"/travel-route.html", "/app.js", "/style.css", "/favicon.ico"}
USER_AGENT = "huetrip-travel-route/1.0"
SEARCH_CACHE_TTL = 300
search_cache = {}
airport_cache = {}
route_cache = {}
search_executor = ThreadPoolExecutor(max_workers=8)


class TravelRouteHandler(SimpleHTTPRequestHandler):
    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path == "/api/local-search":
            self.handle_local_search(parsed)
            return
        if parsed.path == "/api/nearby-airport":
            self.handle_nearby_airport(parsed)
            return
        if parsed.path == "/api/directions":
            self.handle_directions(parsed)
            return
        if parsed.path == "/api/transit":
            self.handle_transit(parsed)
            return
        if parsed.path == "/api/walk":
            self.handle_walk(parsed)
            return
        if parsed.path == "/api/config":
            # 브라우저에서 지도를 띄울 때 쓰는 구글 키 (HTTP 리퍼러 제한을 걸어 두는 키)
            self.send_json({
                "googleMapsKey": env("GOOGLE_MAPS_BROWSER_KEY") or env("GOOGLE_MAPS_API_KEY"),
                "googleMapId": env("GOOGLE_MAP_ID"),
            })
            return
        if parsed.path == "/api/google-route":
            self.handle_google_route(parsed)
            return
        if parsed.path == "/api/popular":
            self.handle_popular()
            return
        if parsed.path == "/api/auth/me":
            self.handle_me()
            return
        if parsed.path == "/api/my-trips":
            username = self.current_user()
            if not username:
                self.send_json({"error": "로그인이 필요해요."}, status=401)
                return
            trips = list(reversed(recommend.user_trips(username)))[:20]
            self.send_json({"trips": trips})
            return
        if parsed.path == "/api/ai-recommend":
            self.handle_ai_recommend(parsed)
            return
        if parsed.path.startswith("/api/"):
            self.send_json({"error": "Unknown API"}, status=404)
            return

        if parsed.path == "/":
            self.path = "/travel-route.html"
            parsed = urlparse(self.path)

        if parsed.path not in PUBLIC_FILES:
            self.send_error(404, "Not Found")
            return

        super().do_GET()

    # ─── POST: 로그인 / 회원가입 / 경로 기록 ──────────────────
    def do_POST(self):
        parsed = urlparse(self.path)
        routes = {
            "/api/auth/register": self.handle_register,
            "/api/auth/login": self.handle_login,
            "/api/auth/logout": self.handle_logout,
            "/api/trips": self.handle_record_trip,
        }
        handler = routes.get(parsed.path)
        if not handler:
            self.send_json({"error": "Unknown API"}, status=404)
            return
        try:
            length = min(int(self.headers.get("Content-Length") or 0), 100_000)
            body = json.loads(self.rfile.read(length).decode("utf-8") or "{}") if length else {}
        except (ValueError, json.JSONDecodeError):
            self.send_json({"error": "잘못된 요청이에요."}, status=400)
            return
        handler(body)

    def session_token(self):
        for part in (self.headers.get("Cookie") or "").split(";"):
            name, _, value = part.strip().partition("=")
            if name == SESSION_COOKIE:
                return value
        return ""

    def current_user(self):
        return recommend.session_user(self.session_token())

    def send_json_with_cookie(self, payload, token, max_age):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header(
            "Set-Cookie",
            f"{SESSION_COOKIE}={token}; Path=/; HttpOnly; SameSite=Lax; Max-Age={max_age}",
        )
        self.end_headers()
        self.wfile.write(body)

    def handle_register(self, body):
        try:
            token = recommend.register(body.get("username"), body.get("password"))
        except ValueError as error:
            self.send_json({"error": str(error)}, status=400)
            return
        self.send_json_with_cookie({"username": body.get("username", "").strip(), "isNew": True}, token, recommend.SESSION_TTL)

    def handle_login(self, body):
        try:
            token = recommend.login(body.get("username"), body.get("password"))
        except ValueError as error:
            self.send_json({"error": str(error)}, status=401)
            return
        self.send_json_with_cookie({"username": body.get("username", "").strip()}, token, recommend.SESSION_TTL)

    def handle_logout(self, body):
        recommend.logout(self.session_token())
        self.send_json_with_cookie({"ok": True}, "", 0)

    def handle_me(self):
        username = self.current_user()
        if not username:
            self.send_json({"username": None})
            return
        self.send_json({"username": username, "tripCount": len(recommend.user_trips(username))})

    def handle_record_trip(self, body):
        username = self.current_user()
        if not username:
            self.send_json({"saved": False, "reason": "not-logged-in"})
            return
        try:
            saved = recommend.record_trip(username, body.get("places") or [], body.get("mode", ""))
        except (ValueError, TypeError, KeyError) as error:
            self.send_json({"error": str(error)}, status=400)
            return
        self.send_json({"saved": saved})

    def handle_popular(self):
        try:
            self.send_json(recommend.analyze())
        except Exception as error:  # 데이터 파일이 깨진 경우 등
            self.send_json({"error": f"분석 실패: {error}", "routes": [], "topPlaces": []}, status=500)

    def handle_ai_recommend(self, parsed):
        username = self.current_user()
        if not username:
            self.send_json({"error": "로그인이 필요해요."}, status=401)
            return
        force = parse_qs(parsed.query).get("force", ["0"])[0] == "1"
        try:
            self.send_json(recommend.ai_recommend(username, SSL_CONTEXT, force=force))
        except RuntimeError as error:
            self.send_json({"error": str(error)}, status=502)

    def end_headers(self):
        # 개발 중 수정한 HTML/JS 가 바로 반영되도록 캐시 끔
        if not self.path.startswith("/api/"):
            self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def handle_local_search(self, parsed):
        query = parse_qs(parsed.query).get("query", [""])[0].strip()
        client_id = env("NAVER_CLIENT_ID")
        client_secret = env("NAVER_CLIENT_SECRET")

        if not client_id or not client_secret:
            self.send_json(
                {"error": "NAVER_CLIENT_ID and NAVER_CLIENT_SECRET are required in .env"},
                status=500,
            )
            return

        if len(query) < 2:
            self.send_json({"items": []})
            return

        cached_items = self.get_cache(search_cache, query)
        if cached_items is not None:
            self.send_json({"items": cached_items})
            return

        items = []
        errors = []
        google_key = env("GOOGLE_MAPS_SERVER_KEY") or env("GOOGLE_MAPS_API_KEY")

        # 네이버(국내)와 구글(해외)을 동시에 조회. 대기 시간은 둘 중 느린 쪽만큼만 걸린다.
        naver_future = search_executor.submit(self.search_naver_local, query, client_id, client_secret)
        google_future = search_executor.submit(self.search_google_places, query, google_key) if google_key else None

        try:
            naver_items = naver_future.result(timeout=4)
        except HTTPError as error:
            naver_items = []
            errors.append(f"Naver local search failed: {error.reason}")
        except (URLError, TimeoutError, FutureTimeoutError, json.JSONDecodeError) as error:
            naver_items = []
            errors.append(f"Naver local search failed: {error}")

        global_items = None
        if google_future:
            try:
                # 국내 장소는 네이버가 더 정확하므로 구글 결과에서는 해외 장소만 사용
                global_items = [i for i in google_future.result(timeout=5) if i["countryCode"] != "kr"]
            except HTTPError as error:
                detail = error.read().decode("utf-8", errors="replace")[:200]
                if not google_places_warning["shown"]:
                    google_places_warning["shown"] = True
                    print(f"[해외 검색] 구글 Places API 오류 {error.code}: 구글 클라우드 콘솔에서 'Places API (New)' 를 켜고, "
                          f"키의 API 제한사항에 추가해 주세요. 지금은 OpenStreetMap 으로 대신 검색해요. ({detail})")
            except (URLError, TimeoutError, FutureTimeoutError, json.JSONDecodeError, KeyError, ValueError) as error:
                errors.append(f"Google place search failed: {error}")

        if global_items is None and self.should_search_global(query, naver_items):
            # 구글을 쓸 수 없을 때만 예전 방식(OpenStreetMap)으로 해외 검색
            try:
                global_items = self.search_global_places(query)
            except (HTTPError, URLError, TimeoutError, json.JSONDecodeError) as error:
                errors.append(f"Global place search failed: {error}")

        if not naver_items and not global_items and errors:
            self.send_json(
                {"error": "Place search request failed", "detail": "; ".join(errors)},
                status=502,
            )
            return

        if global_items and global_items[0].get("source") == "google":
            # 해외 여행용: 구글이 찾은 해외 장소를 먼저, 국내(네이버) 결과는 그 아래에
            items = global_items[:5] + self.sort_places_by_relevance(self.dedupe_places(naver_items), query)
            self.set_cache(search_cache, query, items)
            self.send_json({"items": items})
            return
        items = list(naver_items) + list(global_items or [])

        items = self.sort_places_by_relevance(self.dedupe_places(items), query)
        self.set_cache(search_cache, query, items)
        self.send_json({"items": items})

    def get_cache(self, cache, key):
        cached = cache.get(key)
        if not cached:
            return None
        created_at, value = cached
        if time.time() - created_at > SEARCH_CACHE_TTL:
            cache.pop(key, None)
            return None
        return value

    def set_cache(self, cache, key, value):
        if len(cache) > 200:
            cache.clear()
        cache[key] = (time.time(), value)

    def should_search_global(self, query, naver_items):
        # 현재 지도(Naver Maps)는 한국 전용이라, 한국어 지명 검색까지
        # 매번 해외(OSM/Nominatim) 검색을 돌리면 응답이 느려진다.
        # 해외 검색 의도가 뚜렷할 때만 OSM을 호출한다.
        has_foreign_signal = bool(re.search(r"[A-Za-z]", query)) or any(
            keyword in query.lower()
            for keyword in ("일본", "도쿄", "오사카", "교토", "후쿠오카", "삿포로")
        )
        if not has_foreign_signal:
            return False

        # 해외 신호가 있어도 네이버 결과가 이미 정확히 일치하면 생략
        normalized_query = self.normalize_text(query)
        for item in naver_items[:3]:
            title = self.normalize_text(item.get("title", ""))
            if normalized_query and normalized_query in title:
                return False

        return True

    def search_naver_local(self, query, client_id, client_secret):
        params = urlencode({"query": query, "display": 10, "sort": "random"})
        request = Request(
            f"{NAVER_LOCAL_SEARCH_URL}?{params}",
            headers={
                "X-Naver-Client-Id": client_id,
                "X-Naver-Client-Secret": client_secret,
                "User-Agent": USER_AGENT,
            },
        )

        context = SSL_CONTEXT
        with urlopen(request, timeout=5, context=context) as response:
            payload = json.loads(response.read().decode("utf-8"))
        items = payload.get("items", [])
        for item in items:
            item["countryCode"] = "kr"
            item["source"] = "naver"
        return items

    def search_global_places(self, query):
        params = urlencode(
            {
                "q": query,
                "format": "jsonv2",
                "addressdetails": 1,
                "limit": 10,
                "accept-language": "ko,en",
            }
        )
        request = Request(
            f"{OSM_SEARCH_URL}?{params}",
            headers={"User-Agent": USER_AGENT},
        )

        context = SSL_CONTEXT
        with urlopen(request, timeout=6, context=context) as response:
            payload = json.loads(response.read().decode("utf-8"))

        items = []
        for rank, item in enumerate(payload):
            try:
                items.append(self.normalize_global_place(item, rank))
            except (TypeError, ValueError):
                continue
        return items

    def search_google_places(self, query, key):
        """구글 Places API (New) 텍스트 검색. 한국어 이름(예: 에펠탑, 시부야 스크램블)도 찾는다."""
        body = json.dumps({"textQuery": query, "languageCode": "ko", "pageSize": 6}).encode("utf-8")
        request = Request(
            GOOGLE_PLACES_SEARCH_URL,
            data=body,
            headers={
                "Content-Type": "application/json",
                "X-Goog-Api-Key": key,
                # 요금이 낮은 기본 정보만 요청 (평점·영업시간 등은 받지 않음)
                "X-Goog-FieldMask": "places.id,places.displayName,places.formattedAddress,places.location,"
                                    "places.addressComponents,places.primaryTypeDisplayName",
            },
            method="POST",
        )
        with urlopen(request, timeout=5, context=SSL_CONTEXT) as response:
            payload = json.loads(response.read().decode("utf-8"))
        items = []
        for rank, place in enumerate(payload.get("places", [])):
            location = place.get("location") or {}
            if "latitude" not in location:
                continue
            lat, lng = float(location["latitude"]), float(location["longitude"])
            country = next(
                (c.get("shortText", "") for c in place.get("addressComponents", []) if "country" in (c.get("types") or [])),
                "",
            )
            address = place.get("formattedAddress", "")
            items.append({
                "title": (place.get("displayName") or {}).get("text") or query,
                "category": (place.get("primaryTypeDisplayName") or {}).get("text", "") or "해외 장소",
                "address": address,
                "roadAddress": address,
                "mapx": str(round(lng * 10000000)),
                "mapy": str(round(lat * 10000000)),
                "lat": lat,
                "lng": lng,
                "searchRank": rank,
                "countryCode": country.lower(),
                "placeId": place.get("id", ""),
                "source": "google",
            })
        return items

    def normalize_global_place(self, item, rank):
        title = (
            item.get("name")
            or item.get("display_name", "").split(",", 1)[0].strip()
            or "해외 장소"
        )
        lat = float(item.get("lat"))
        lng = float(item.get("lon"))
        category_parts = [item.get("class", ""), item.get("type", "")]
        category = ">".join(part for part in category_parts if part)
        address = item.get("display_name", "")

        return {
            "title": title,
            "category": category or "해외 장소",
            "address": address,
            "roadAddress": address,
            "mapx": str(round(lng * 10000000)),
            "mapy": str(round(lat * 10000000)),
            "lat": lat,
            "lng": lng,
            "importance": float(item.get("importance") or 0),
            "searchRank": rank,
            "countryCode": (item.get("address") or {}).get("country_code", "").lower(),
            "source": "osm",
        }

    def handle_nearby_airport(self, parsed):
        params = parse_qs(parsed.query)
        try:
            lat = float(params.get("lat", [""])[0])
            lng = float(params.get("lng", [""])[0])
        except ValueError:
            self.send_json({"error": "lat and lng are required"}, status=400)
            return

        cache_key = f"{lat:.3f},{lng:.3f}"
        cached_airport = self.get_cache(airport_cache, cache_key)
        if cached_airport is not None:
            self.send_json({"airport": cached_airport})
            return

        try:
            airport = self.find_nearest_airport(lat, lng)
        except (HTTPError, URLError, TimeoutError, json.JSONDecodeError) as error:
            self.send_json(
                {"error": "Airport search failed", "detail": str(error)},
                status=502,
            )
            return

        if not airport:
            self.send_json({"error": "No airport found"}, status=404)
            return

        self.set_cache(airport_cache, cache_key, airport)
        self.send_json({"airport": airport})

    def find_nearest_airport(self, lat, lng):
        for delta in (0.8, 2.0, 5.0, 10.0, 18.0):
            params = urlencode(
                {
                    "q": "airport",
                    "format": "jsonv2",
                    "addressdetails": 1,
                    "limit": 12,
                    "accept-language": "ko,en",
                    "bounded": 1,
                    "viewbox": f"{lng - delta},{lat + delta},{lng + delta},{lat - delta}",
                }
            )
            request = Request(
                f"{OSM_SEARCH_URL}?{params}",
                headers={"User-Agent": USER_AGENT},
            )
            context = SSL_CONTEXT
            with urlopen(request, timeout=6, context=context) as response:
                payload = json.loads(response.read().decode("utf-8"))

            airports = []
            for rank, item in enumerate(payload):
                if item.get("category") != "aeroway" or item.get("type") != "aerodrome":
                    continue
                try:
                    airport = self.normalize_global_place(item, rank)
                except (TypeError, ValueError):
                    continue
                distance = self.haversine(lat, lng, airport["lat"], airport["lng"])
                airport["distanceKm"] = distance
                airports.append(airport)

            if airports:
                airports.sort(
                    key=lambda item: (
                        item["distanceKm"] - float(item.get("importance") or 0) * 80,
                        item["distanceKm"],
                    )
                )
                return airports[0]
        return None

    def haversine(self, lat1, lng1, lat2, lng2):
        radius = 6371
        dlat = math.radians(lat2 - lat1)
        dlng = math.radians(lng2 - lng1)
        a = (
            math.sin(dlat / 2) ** 2
            + math.cos(math.radians(lat1))
            * math.cos(math.radians(lat2))
            * math.sin(dlng / 2) ** 2
        )
        return radius * 2 * math.asin(math.sqrt(a))

    def dedupe_places(self, items):
        seen = set()
        unique = []
        for item in items:
            title = self.normalize_text(item.get("title", ""))
            lat = item.get("lat") or item.get("mapy")
            lng = item.get("lng") or item.get("mapx")
            key = (title, str(lat)[:8], str(lng)[:8])
            if key in seen:
                continue
            seen.add(key)
            unique.append(item)
        return unique[:15]

    def sort_places_by_relevance(self, items, query):
        normalized_query = self.normalize_text(query)

        def score(item):
            title = self.normalize_text(item.get("title", ""))
            source_priority = 0 if item.get("source") == "osm" else 1
            rank = int(item.get("searchRank") or 99)
            importance = float(item.get("importance") or 0)

            if title == normalized_query:
                return (0, source_priority, rank, -importance)
            if title.startswith(normalized_query):
                return (1, source_priority, rank, -importance)
            if normalized_query and normalized_query in title:
                return (2, source_priority, rank, -importance)

            if item.get("source") == "osm":
                if rank < 3 or importance >= 0.6:
                    return (3, rank, -importance)

            return (4, source_priority, rank, -importance)

        return sorted(items, key=score)

    def normalize_text(self, value):
        text = re.sub(r"<[^>]*>", "", unescape(str(value)))
        return re.sub(r"[^0-9A-Za-z가-힣]", "", text).lower()

    def handle_directions(self, parsed):
        params = parse_qs(parsed.query)
        start = params.get("start", [""])[0].strip()
        goal = params.get("goal", [""])[0].strip()
        option = params.get("option", ["trafast"])[0].strip() or "trafast"
        key_id = env("NAVER_MAPS_KEY_ID")
        key = env("NAVER_MAPS_KEY")

        if not start or not goal:
            self.send_json({"error": "start and goal are required"}, status=400)
            return

        if not key_id or not key:
            self.send_json(
                {"error": "NAVER_MAPS_KEY_ID and NAVER_MAPS_KEY are required in .env"},
                status=501,
            )
            return

        query = urlencode({"start": start, "goal": goal, "option": option})
        request = Request(
            f"{NAVER_DIRECTIONS_URL}?{query}",
            headers={
                "x-ncp-apigw-api-key-id": key_id,
                "x-ncp-apigw-api-key": key,
            },
        )

        try:
            context = SSL_CONTEXT
            with urlopen(request, timeout=8, context=context) as response:
                payload = json.loads(response.read().decode("utf-8"))
        except HTTPError as error:
            detail = error.read().decode("utf-8", errors="replace")
            self.send_json({"error": error.reason, "detail": detail}, status=error.code)
            return
        except (URLError, TimeoutError, json.JSONDecodeError) as error:
            self.send_json(
                {"error": "Directions request failed", "detail": str(error)},
                status=502,
            )
            return

        route = payload.get("route") or {}
        candidates = (
            route.get(option)
            or route.get("traoptimal")
            or []
        )
        if not candidates:
            self.send_json({"error": "No route found"}, status=404)
            return

        result = candidates[0]
        summary = result.get("summary", {})
        self.send_json(
            {
                "path": result.get("path", []),
                "guide": result.get("guide", []),
                "section": result.get("section", []),
                "distance": summary.get("distance", 0),
                "duration": summary.get("duration", 0),
            }
        )

    # ─── 카카오 경로 API (대중교통 / 도보) ─────────────────────────
    def parse_route_coords(self, parsed):
        params = parse_qs(parsed.query)
        try:
            values = [float(params.get(name, [""])[0]) for name in ("sx", "sy", "ex", "ey")]
        except ValueError:
            return None
        return values

    def kakao_get(self, url, params):
        """카카오 REST API 호출 + 10분 캐시. (status_code, payload) 를 돌려준다."""
        key = env("KAKAO_REST_API_KEY")
        if not key:
            return 501, {"error": "KAKAO_REST_API_KEY is required in .env"}

        cache_key = url + "?" + urlencode(sorted(params.items()))
        cached = route_cache.get(cache_key)
        if cached and time.time() - cached[0] < ROUTE_CACHE_TTL:
            return 200, cached[1]

        request = Request(
            f"{url}?{urlencode(params)}",
            headers={"Authorization": f"KakaoAK {key}", "User-Agent": USER_AGENT},
        )
        try:
            with urlopen(request, timeout=8, context=SSL_CONTEXT) as response:
                payload = json.loads(response.read().decode("utf-8"))
        except HTTPError as error:
            detail = error.read().decode("utf-8", errors="replace")
            message = "Kakao API error"
            if '"code":-10' in detail.replace(" ", ""):
                message = "카카오 무료 호출 한도를 초과했거나 카카오맵 사용 설정이 꺼져 있습니다."
            elif error.code in (401, 403):
                message = "카카오 REST API 키가 올바르지 않거나 권한이 없습니다."
            return error.code, {"error": message, "detail": detail}
        except (URLError, TimeoutError, json.JSONDecodeError) as error:
            return 502, {"error": "Kakao request failed", "detail": str(error)}

        if len(route_cache) > 500:
            route_cache.clear()
        route_cache[cache_key] = (time.time(), payload)
        return 200, payload

    def handle_transit(self, parsed):
        coords = self.parse_route_coords(parsed)
        if not coords:
            self.send_json({"error": "sx, sy, ex, ey are required"}, status=400)
            return
        sx, sy, ex, ey = coords
        status, payload = self.kakao_get(
            KAKAO_TRANSIT_URL,
            {"start_x": sx, "start_y": sy, "end_x": ex, "end_y": ey},
        )
        if status != 200:
            self.send_json(payload, status=status)
            return

        result_status = payload.get("status", "")
        if result_status != "OK":
            # NO_RESULTS(너무 가깝거나 노선 없음) 등은 정상 응답으로 돌려주고 화면에서 도보로 대체
            self.send_json({"status": result_status, "routes": []})
            return

        hour = datetime.now(KST).hour
        is_daytime = 5 <= hour < 23
        routes = []
        for raw_route in payload.get("routes", []):
            route = self.normalize_transit_route(raw_route, is_daytime)
            if route:
                routes.append(route)

        routes.sort(key=lambda item: (item["totalTime"], item["transfers"]))
        self.send_json(
            {
                "status": "OK" if routes else "NO_RESULTS",
                "routes": routes[:5],
                "landingUrl": (payload.get("properties") or {}).get("landingURL", ""),
                # 카카오 응답은 시간표가 아닌 평균 소요시간 기준 (출발 시각 파라미터 없음)
                "basis": "average",
                "searchedAt": datetime.now(KST).strftime("%H:%M"),
            }
        )

    def normalize_transit_route(self, raw_route, is_daytime):
        props = raw_route.get("properties") or {}
        steps = []
        step_time = 0
        step_distance = 0

        for raw_step in raw_route.get("steps", []):
            sp = raw_step.get("properties") or {}
            step_type = sp.get("type", "")
            lines = []
            seen = set()
            for vehicle in sp.get("vehicles") or []:
                name = str(vehicle.get("name", "")).strip()
                if not name or name in seen:
                    continue
                if is_daytime and "심야" in name:
                    continue  # 낮 시간에는 심야버스 후보 제외
                seen.add(name)
                lines.append({"name": name, "type": vehicle.get("type", "")})

            if step_type in ("BUS", "SUBWAY") and (sp.get("vehicles") or []) and not lines:
                return None  # 이 구간을 지금 탈 수 있는 노선이 없음 (심야 전용)

            stops = [stop.get("name", "") for stop in sp.get("stops") or []]
            steps.append(
                {
                    "type": step_type,
                    "time": int(sp.get("time") or 0),
                    "distance": int(sp.get("distance") or 0),
                    "guidance": sp.get("guidance", ""),
                    "lines": lines,
                    "stops": stops,
                    "points": (raw_step.get("path") or {}).get("points", []),
                }
            )
            step_time += int(sp.get("time") or 0)
            step_distance += int(sp.get("distance") or 0)

        total_time = int(props.get("totalTime") or 0)
        total_distance = int(props.get("totalDistance") or 0)
        return {
            "type": props.get("type", ""),
            "totalTime": total_time,
            "totalDistance": total_distance,
            "transfers": int(props.get("transfers") or 0),
            "fare": props.get("fare") or {},
            "steps": steps,
            # 응답에 없는 출발지→정류장, 정류장→도착지 도보와 대기 시간 (총시간 - 구간 합)
            "accessTime": max(0, total_time - step_time),
            "accessDistance": max(0, total_distance - step_distance),
        }

    # ─── 구글 Routes API (해외 구간) ───────────────────────────
    @staticmethod
    def decode_polyline(encoded):
        """구글 인코딩 폴리라인 → [[lng, lat], ...] (카카오 응답과 같은 순서)"""
        points, index, lat, lng = [], 0, 0, 0
        while index < len(encoded):
            for axis in (0, 1):
                shift = result = 0
                while True:
                    byte = ord(encoded[index]) - 63
                    index += 1
                    result |= (byte & 0x1F) << shift
                    shift += 5
                    if byte < 0x20:
                        break
                delta = ~(result >> 1) if result & 1 else result >> 1
                if axis == 0:
                    lat += delta
                else:
                    lng += delta
            points.append([lng / 1e5, lat / 1e5])
        return points

    @staticmethod
    def seconds(value):
        try:
            return int(float(str(value or "0").rstrip("s")))
        except ValueError:
            return 0

    def handle_google_route(self, parsed):
        coords = self.parse_route_coords(parsed)
        mode = parse_qs(parsed.query).get("mode", ["car"])[0]
        if not coords or mode not in GOOGLE_MODES:
            self.send_json({"error": "sx, sy, ex, ey, mode(car|transit|walk) are required"}, status=400)
            return
        key = env("GOOGLE_MAPS_SERVER_KEY") or env("GOOGLE_MAPS_API_KEY")
        if not key:
            self.send_json({"error": "GOOGLE_MAPS_API_KEY is required in .env"}, status=501)
            return
        sx, sy, ex, ey = coords
        body = {
            "origin": {"location": {"latLng": {"latitude": sy, "longitude": sx}}},
            "destination": {"location": {"latLng": {"latitude": ey, "longitude": ex}}},
            "travelMode": GOOGLE_MODES[mode],
            "languageCode": "ko",
            "units": "METRIC",
        }
        step_fields = "routes.legs.steps.distanceMeters,routes.legs.steps.staticDuration,routes.legs.steps.polyline.encodedPolyline,routes.legs.steps.navigationInstruction.instructions,routes.legs.steps.travelMode"
        if mode == "car":
            body["routingPreference"] = "TRAFFIC_AWARE"
            fields = "routes.distanceMeters,routes.duration,routes.polyline.encodedPolyline," + step_fields
        elif mode == "walk":
            fields = "routes.distanceMeters,routes.duration,routes.polyline.encodedPolyline," + step_fields
        else:
            # 대중교통: 지금 출발 기준 시간표 경로 + 대안 경로
            body["computeAlternativeRoutes"] = True
            body["departureTime"] = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
            fields = ("routes.distanceMeters,routes.duration,routes.travelAdvisory.transitFare,"
                      "routes.localizedValues.transitFare," + step_fields + ",routes.legs.steps.transitDetails")

        cache_key = json.dumps([body["origin"], body["destination"], mode], sort_keys=True)
        cached = route_cache.get(cache_key)
        ttl = 120 if mode == "transit" else ROUTE_CACHE_TTL  # 시간표 기반이라 짧게
        if cached and time.time() - cached[0] < ttl:
            self.send_json(cached[1])
            return

        request = Request(
            GOOGLE_ROUTES_URL,
            data=json.dumps(body).encode("utf-8"),
            headers={"Content-Type": "application/json", "X-Goog-Api-Key": key, "X-Goog-FieldMask": fields},
            method="POST",
        )
        try:
            with urlopen(request, timeout=10, context=SSL_CONTEXT) as response:
                payload = json.loads(response.read().decode("utf-8"))
        except HTTPError as error:
            detail = error.read().decode("utf-8", errors="replace")[:400]
            message = "구글 경로 요청 실패"
            if error.code in (401, 403):
                message = "구글 API 키가 올바르지 않거나 Routes API 가 켜져 있지 않아요."
            self.send_json({"error": message, "detail": detail}, status=error.code)
            return
        except (URLError, TimeoutError, json.JSONDecodeError) as error:
            self.send_json({"error": "Google request failed", "detail": str(error)}, status=502)
            return

        routes = payload.get("routes") or []
        if not routes:
            result = {"status": "NO_RESULTS", "routes": []}
        elif mode == "transit":
            normalized = [r for r in (self.normalize_google_transit(route) for route in routes[:4]) if r]
            normalized.sort(key=lambda item: (item["totalTime"], item["transfers"]))
            result = {
                "status": "OK" if normalized else "NO_RESULTS",
                "routes": normalized,
                "provider": "google",
                "basis": "schedule",
                "searchedAt": datetime.now(KST).strftime("%H:%M"),
            }
        else:
            route = routes[0]
            steps = [step for leg in route.get("legs", []) for step in leg.get("steps", [])]
            result = {
                "status": "OK",
                "provider": "google",
                "distance": int(route.get("distanceMeters") or 0),
                "duration": self.seconds(route.get("duration")),
                "points": self.decode_polyline((route.get("polyline") or {}).get("encodedPolyline", "")),
                "guides": [
                    {"text": (s.get("navigationInstruction") or {}).get("instructions", ""), "distance": int(s.get("distanceMeters") or 0)}
                    for s in steps if (s.get("navigationInstruction") or {}).get("instructions")
                ],
            }
        route_cache[cache_key] = (time.time(), result)
        self.send_json(result)

    def normalize_google_transit(self, route):
        """구글 대중교통 경로를 카카오 경로와 같은 모양으로 맞춘다 (화면 코드를 함께 쓰기 위해)."""
        steps = []
        for leg in route.get("legs", []):
            for raw in leg.get("steps", []):
                points = self.decode_polyline(((raw.get("polyline") or {}).get("encodedPolyline")) or "")
                time_sec = self.seconds(raw.get("staticDuration"))
                distance = int(raw.get("distanceMeters") or 0)
                details = raw.get("transitDetails")
                if raw.get("travelMode") == "TRANSIT" and details:
                    line = details.get("transitLine") or {}
                    vehicle = (line.get("vehicle") or {}).get("type", "")
                    stop = details.get("stopDetails") or {}
                    local = details.get("localizedValues") or {}
                    steps.append({
                        "type": "SUBWAY" if vehicle in GOOGLE_RAIL_TYPES else "BUS",
                        "vehicle": vehicle,
                        "time": time_sec,
                        "distance": distance,
                        "guidance": details.get("headsign", ""),
                        "lines": [{
                            "name": line.get("nameShort") or line.get("name") or "",
                            "type": ((line.get("vehicle") or {}).get("name") or {}).get("text", ""),
                            "color": line.get("color", ""),
                        }],
                        "stops": [(stop.get("departureStop") or {}).get("name", ""), (stop.get("arrivalStop") or {}).get("name", "")],
                        "stopCount": int(details.get("stopCount") or 0),
                        "departureText": ((local.get("departureTime") or {}).get("time") or {}).get("text", ""),
                        "points": points,
                    })
                else:
                    # 이어지는 도보 안내는 하나의 도보 구간으로 합친다
                    if steps and steps[-1]["type"] == "WALKING":
                        steps[-1]["time"] += time_sec
                        steps[-1]["distance"] += distance
                        steps[-1]["points"].extend(points)
                    else:
                        steps.append({"type": "WALKING", "time": time_sec, "distance": distance,
                                      "guidance": "도보", "lines": [], "stops": [], "points": points})
        rides = [s for s in steps if s["type"] != "WALKING"]
        if not rides:
            return None
        fare = (route.get("travelAdvisory") or {}).get("transitFare") or {}
        fare_text = ((route.get("localizedValues") or {}).get("transitFare") or {}).get("text", "")
        fare_value = None
        if fare.get("currencyCode"):
            fare_value = int(fare.get("units") or 0) + int(fare.get("nanos") or 0) / 1e9
        return {
            "type": rides[0]["type"],
            "totalTime": self.seconds(route.get("duration")),
            "totalDistance": int(route.get("distanceMeters") or 0),
            "transfers": max(0, len(rides) - 1),
            "fare": {"value": fare_value, "currency": fare.get("currencyCode", ""), "text": fare_text} if (fare_value is not None or fare_text) else {},
            "steps": steps,
            "accessTime": 0,  # 구글은 도보 구간이 steps 안에 들어 있음
            "accessDistance": 0,
        }

    def handle_walk(self, parsed):
        coords = self.parse_route_coords(parsed)
        if not coords:
            self.send_json({"error": "sx, sy, ex, ey are required"}, status=400)
            return
        sx, sy, ex, ey = coords
        status, payload = self.kakao_get(
            KAKAO_WALK_URL,
            {"start_x": sx, "start_y": sy, "end_x": ex, "end_y": ey},
        )
        if status != 200:
            self.send_json(payload, status=status)
            return

        result_status = payload.get("status", "")
        route = payload.get("route") or {}
        if result_status != "OK" or not route:
            self.send_json({"status": result_status or "ROUTE_RESULT_NOT_FOUND"})
            return

        points = []
        guides = []
        for leg in route.get("legs", []):
            for step in leg.get("steps", []):
                sp = step.get("properties") or {}
                for point in (step.get("path") or {}).get("points", []):
                    if not points or points[-1] != point:
                        points.append(point)
                if sp.get("guidance"):
                    guides.append({"text": sp.get("guidance"), "distance": sp.get("distance", 0)})

        props = route.get("properties") or {}
        self.send_json(
            {
                "status": "OK",
                "distance": int(props.get("totalDistance") or 0),
                "duration": int(props.get("totalTime") or 0),
                "points": points,
                "guides": guides,
            }
        )

    def send_json(self, payload, status=200):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "8000"))
    for name, purpose in (
        ("NAVER_CLIENT_ID", "장소 검색"),
        ("NAVER_CLIENT_SECRET", "장소 검색"),
        ("NAVER_MAPS_KEY_ID", "자동차 경로"),
        ("NAVER_MAPS_KEY", "자동차 경로"),
        ("KAKAO_REST_API_KEY", "대중교통·도보 경로"),
        ("GEMINI_API_KEY", "AI 추천 경로"),
        ("GOOGLE_MAPS_API_KEY", "지도 화면·해외 경로"),
    ):
        print(f"  {'✔' if env(name) else '✘ 없음'}  {name} ({purpose})")
    # 샘플 여행 데이터: 처음 한 번만 만들고 data/trips.json 에 저장 (이후 실행에서는 그대로 사용)
    import generate_sample_trips

    sample_count = generate_sample_trips.sample_trip_count()
    if generate_sample_trips.samples_up_to_date():
        print(f"  ✔  샘플 여행 데이터 {sample_count}개 사용 (data/trips.json)")
    else:
        if sample_count:
            print("  …  저장된 샘플이 예전 형식(국내 위주)이라 해외 위주로 한 번만 새로 만들어요. 다 만들 때까지는 예전 데이터를 보여줘요.")
        else:
            print("  …  샘플 여행 데이터가 없어서 처음 한 번만 만들어요. 서버는 바로 사용할 수 있어요.")

        def build_samples():
            try:
                generate_sample_trips.generate(force=True, ssl_context=SSL_CONTEXT, log=lambda msg: print(f"     [샘플 생성] {msg}"))
            except Exception as error:  # 실패해도 서버는 계속 동작
                print(f"     [샘플 생성] 실패: {error}")

        threading.Thread(target=build_samples, daemon=True).start()

    # 어느 폴더에서 실행해도 이 파일이 있는 폴더의 HTML/JS/CSS 를 제공
    handler = partial(TravelRouteHandler, directory=BASE_DIR)
    # 내 컴퓨터에서는 127.0.0.1(나만 접속), 인터넷 서버(Render 등)에서는 HOST=0.0.0.0 으로 바깥 접속 허용
    host = os.environ.get("HOST", "127.0.0.1")
    server = ThreadingHTTPServer((host, port), handler)
    print(f"Serving travel route app at http://{host}:{port}")
    server.serve_forever()
