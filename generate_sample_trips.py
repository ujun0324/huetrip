"""사용자가 아직 없으니, AI로 '가상의 사용자 여행 100개'를 만들어 분석용 데이터를 채운다.
해외여행 앱이라 약 80%는 해외 도시(도쿄·파리·방콕 등), 20%는 국내 대표 도시로 만든다.

※ 한 번 만들면 data/trips.json 에 저장되고, 다음부터는 다시 만들지 않습니다.
  서버(travel_route_server.py)를 켤 때 데이터가 없거나 예전 형식(국내 위주)이면 서버가 알아서 한 번 만들어요.

사용법 (huetrip 폴더에서):
    python3 generate_sample_trips.py          # 데이터가 없을 때만 Gemini 로 생성
    python3 generate_sample_trips.py --force  # 이미 있어도 새로 만들기
    python3 generate_sample_trips.py --offline   # Gemini 없이 내장 목록에서 무작위 생성
    python3 generate_sample_trips.py --count 50  # 개수 바꾸기

순서
  1) Gemini 가 도시·테마별 여행 경로(장소 이름 목록)를 만든다
  2) 장소마다 실제 좌표를 찾는다: 해외는 구글 장소 검색, 국내는 네이버 검색 (같은 이름은 한 번만 검색)
  3) data/trips.json 에 저장한다. 사용자가 직접 만든 경로(source=user)는 지우지 않는다.
"""
import argparse
import random
import sys
import time

from recommend import (
    DAY_TRIP_MAX_KM, OVERSEAS_REGIONS, SAMPLE_VERSION, clean_name, compact_subset, gemini_json, geocode_place,
    is_overseas_region, load_sample_version, load_trips, normalize_region, place_names, save_trips,
)

SSL_CONTEXT = None  # main() 또는 서버가 generate() 를 부를 때 채워짐

# 도시별 등장 비율 (숫자가 클수록 자주 나옴). 해외 합계 ≈ 80%, 국내 ≈ 20%
REGION_WEIGHTS = {
    "도쿄": 11, "오사카": 9, "파리": 8, "교토": 6, "후쿠오카": 6, "방콕": 6, "타이베이": 6, "다낭": 5,
    "런던": 5, "로마": 4, "바르셀로나": 4, "뉴욕": 4, "싱가포르": 3, "홍콩": 3,
    "서울": 9, "부산": 6, "제주": 5,
}
THEMES = ["맛집 탐방", "역사·문화", "자연·산책", "카페 투어", "야경", "가족 여행", "데이트", "사진 명소", "쇼핑", "미술관·박물관"]

# Gemini 를 쓸 수 없을 때 쓰는 내장 장소 목록: 도시 → 하루에 함께 돌 수 있는 권역 → 장소 (앞쪽일수록 인기 많음)
# 해외 장소는 '한국어 이름|검색용 영어 이름' 형식
OFFLINE_PLACES = {
    "도쿄": {
        "아사쿠사·우에노": ["센소지|Senso-ji", "나카미세 거리|Nakamise Shopping Street", "도쿄 스카이트리|Tokyo Skytree", "우에노 공원|Ueno Park", "아메요코 시장|Ameya-Yokocho", "도쿄 국립박물관|Tokyo National Museum"],
        "시부야·하라주쿠": ["시부야 스크램블 교차로|Shibuya Scramble Crossing", "메이지 신궁|Meiji Jingu", "다케시타 거리|Takeshita Street", "시부야 스카이|Shibuya Sky", "오모테산도|Omotesando", "요요기 공원|Yoyogi Park"],
        "긴자·도쿄역": ["도쿄역|Tokyo Station", "긴자|Ginza", "쓰키지 장외시장|Tsukiji Outer Market", "황궁 히가시교엔|Imperial Palace East Gardens", "히비야 공원|Hibiya Park"],
        "신주쿠": ["신주쿠 교엔|Shinjuku Gyoen", "도쿄도청 전망대|Tokyo Metropolitan Government Building", "오모이데 요코초|Omoide Yokocho", "가부키초|Kabukicho"],
    },
    "오사카": {
        "난바·도톤보리": ["도톤보리|Dotonbori", "구로몬 시장|Kuromon Ichiba Market", "신사이바시스지|Shinsaibashi-suji", "호젠지 요코초|Hozenji Yokocho", "아메리카무라|Amerikamura"],
        "오사카성·우메다": ["오사카성|Osaka Castle", "우메다 스카이 빌딩|Umeda Sky Building", "나카노시마 공원|Nakanoshima Park", "덴진바시스지 상점가|Tenjinbashisuji Shopping Street"],
        "신세카이": ["쓰텐카쿠|Tsutenkaku", "신세카이|Shinsekai", "아베노 하루카스|Abeno Harukas", "덴노지 공원|Tennoji Park"],
    },
    "교토": {
        "히가시야마": ["기요미즈데라|Kiyomizu-dera", "니넨자카|Ninenzaka", "야사카 신사|Yasaka Shrine", "기온|Gion", "니시키 시장|Nishiki Market", "철학의 길|Philosopher's Path"],
        "후시미": ["후시미 이나리 신사|Fushimi Inari Taisha", "도후쿠지|Tofuku-ji", "산주산겐도|Sanjusangen-do"],
        "아라시야마": ["아라시야마 대나무 숲|Arashiyama Bamboo Grove", "덴류지|Tenryu-ji", "도게쓰교|Togetsukyo Bridge", "금각사|Kinkaku-ji"],
    },
    "후쿠오카": {
        "하카타·텐진": ["캐널시티 하카타|Canal City Hakata", "나카스 포장마차 거리|Nakasu Yatai", "구시다 신사|Kushida Shrine", "텐진 지하상가|Tenjin Underground Mall", "오호리 공원|Ohori Park", "후쿠오카 타워|Fukuoka Tower"],
    },
    "타이베이": {
        "신이": ["타이베이 101|Taipei 101", "국립 국부기념관|Sun Yat-sen Memorial Hall", "샹산|Elephant Mountain", "라오허제 야시장|Raohe Night Market"],
        "중정·완화": ["중정기념당|Chiang Kai-shek Memorial Hall", "시먼딩|Ximending", "룽산사|Longshan Temple", "화산1914 문창원구|Huashan 1914 Creative Park", "융캉제|Yongkang Street"],
        "스린": ["스린 야시장|Shilin Night Market", "국립고궁박물원|National Palace Museum", "단수이 라오제|Tamsui Old Street"],
    },
    "홍콩": {
        "침사추이": ["침사추이 스타의 거리|Avenue of Stars Hong Kong", "스타페리 선착장|Star Ferry Tsim Sha Tsui", "템플 스트리트 야시장|Temple Street Night Market", "레이디스 마켓|Ladies' Market"],
        "센트럴": ["빅토리아 피크|Victoria Peak", "미드레벨 에스컬레이터|Central-Mid-Levels Escalator", "소호|SoHo Hong Kong", "만모사원|Man Mo Temple"],
    },
    "방콕": {
        "라따나꼬신": ["왕궁|Grand Palace Bangkok", "왓 포|Wat Pho", "왓 아룬|Wat Arun", "카오산 로드|Khao San Road"],
        "시암·수쿰윗": ["시암 파라곤|Siam Paragon", "짐 톰슨 하우스|Jim Thompson House", "룸피니 공원|Lumphini Park", "아이콘시암|ICONSIAM"],
        "짜뚜짝": ["짜뚜짝 주말시장|Chatuchak Weekend Market", "짓페어 야시장|Jodd Fairs"],
    },
    "다낭": {
        "시내·해변": ["미케 해변|My Khe Beach", "용다리|Dragon Bridge", "한 시장|Han Market", "다낭 대성당|Da Nang Cathedral", "선짜 야시장|Son Tra Night Market", "린응사|Linh Ung Pagoda"],
        "오행산": ["오행산|Marble Mountains", "논느억 해변|Non Nuoc Beach"],
    },
    "싱가포르": {
        "마리나 베이": ["마리나 베이 샌즈|Marina Bay Sands", "가든스 바이 더 베이|Gardens by the Bay", "멀라이언 파크|Merlion Park", "클락 키|Clarke Quay", "차이나타운|Chinatown Singapore"],
        "오차드": ["오차드 로드|Orchard Road", "싱가포르 보태닉 가든|Singapore Botanic Gardens", "리틀 인디아|Little India Singapore"],
    },
    "파리": {
        "에펠탑 주변": ["에펠탑|Eiffel Tower", "트로카데로 광장|Trocadéro", "샹젤리제 거리|Champs-Élysées", "개선문|Arc de Triomphe", "센강 유람선|Bateaux Mouches"],
        "루브르·마레": ["루브르 박물관|Louvre Museum", "튈르리 정원|Tuileries Garden", "노트르담 대성당|Notre-Dame de Paris", "생트샤펠|Sainte-Chapelle", "마레 지구|Le Marais", "퐁피두 센터|Centre Pompidou"],
        "몽마르트르": ["사크레쾨르 대성당|Sacré-Cœur", "몽마르트르 테르트르 광장|Place du Tertre", "물랭 루주|Moulin Rouge", "오르세 미술관|Musée d'Orsay"],
    },
    "런던": {
        "웨스트민스터": ["빅벤|Big Ben", "웨스트민스터 사원|Westminster Abbey", "버킹엄 궁전|Buckingham Palace", "런던 아이|London Eye", "트래펄가 광장|Trafalgar Square", "내셔널 갤러리|National Gallery"],
        "시티·사우스뱅크": ["타워 브리지|Tower Bridge", "런던탑|Tower of London", "버로우 마켓|Borough Market", "테이트 모던|Tate Modern", "세인트 폴 대성당|St Paul's Cathedral"],
        "소호·코번트가든": ["코번트 가든|Covent Garden", "대영박물관|British Museum", "피카딜리 서커스|Piccadilly Circus", "리버티 백화점|Liberty London"],
    },
    "로마": {
        "고대 로마": ["콜로세움|Colosseum", "포로 로마노|Roman Forum", "팔라티노 언덕|Palatine Hill", "진실의 입|Bocca della Verità"],
        "역사 지구": ["트레비 분수|Trevi Fountain", "판테온|Pantheon", "나보나 광장|Piazza Navona", "스페인 계단|Spanish Steps", "캄포 데 피오리|Campo de' Fiori"],
        "바티칸": ["성 베드로 대성당|St. Peter's Basilica", "바티칸 박물관|Vatican Museums", "산탄젤로 성|Castel Sant'Angelo", "트라스테베레|Trastevere"],
    },
    "바르셀로나": {
        "에이샴플레": ["사그라다 파밀리아|Sagrada Família", "카사 바트요|Casa Batlló", "카사 밀라|Casa Milà", "그라시아 거리|Passeig de Gràcia"],
        "고딕 지구": ["람블라스 거리|La Rambla", "보케리아 시장|La Boqueria", "바르셀로나 대성당|Barcelona Cathedral", "피카소 미술관|Museu Picasso", "바르셀로네타 해변|Barceloneta Beach"],
        "그라시아·몬주익": ["구엘 공원|Park Güell", "몬주익 성|Montjuïc Castle", "스페인 광장|Plaça d'Espanya"],
    },
    "뉴욕": {
        "미드타운": ["타임스 스퀘어|Times Square", "엠파이어 스테이트 빌딩|Empire State Building", "록펠러 센터|Rockefeller Center", "센트럴 파크|Central Park", "뉴욕 현대미술관|MoMA", "그랜드 센트럴 터미널|Grand Central Terminal"],
        "로어 맨해튼": ["자유의 여신상 페리|Statue of Liberty Ferry", "월스트리트|Wall Street", "9/11 메모리얼|9/11 Memorial", "브루클린 브리지|Brooklyn Bridge", "덤보|DUMBO"],
        "첼시": ["하이라인|The High Line", "첼시 마켓|Chelsea Market", "베슬|The Vessel", "그리니치 빌리지|Greenwich Village"],
    },
    "서울": {
        "종로·중구": ["경복궁", "북촌한옥마을", "인사동", "창덕궁", "광장시장", "익선동", "명동", "남산서울타워", "청계천", "덕수궁"],
        "성수·뚝섬": ["성수동 카페거리", "서울숲", "뚝섬한강공원", "언더스탠드에비뉴"],
        "홍대·연남": ["홍대입구", "연남동 경의선숲길", "망원시장", "망원한강공원"],
    },
    "부산": {
        "해운대권": ["해운대해수욕장", "더베이101", "동백섬", "해운대 블루라인파크", "광안리해수욕장"],
        "원도심권": ["감천문화마을", "자갈치시장", "국제시장", "BIFF광장", "흰여울문화마을"],
    },
    "제주": {
        "동부": ["성산일출봉", "섭지코지", "광치기해변", "월정리해변", "비자림"],
        "서부": ["협재해수욕장", "한림공원", "금능해수욕장", "오설록 티뮤지엄", "새별오름"],
    },
}


def weighted_pick(places, k):
    weights = [1 / (i + 1) ** 0.8 for i in range(len(places))]  # 앞쪽 장소가 더 자주 뽑힘
    chosen = []
    while len(chosen) < k:
        place = random.choices(places, weights=weights)[0]
        if place not in chosen:
            chosen.append(place)
    return chosen


def region_plan(count):
    """도시 비율에 맞춰 여행 count 개의 도시를 미리 정한다 (Gemini 가 한쪽으로 쏠리지 않게)."""
    names = list(REGION_WEIGHTS)
    total = sum(REGION_WEIGHTS.values())
    plan = []
    for name in names:
        plan += [name] * round(count * REGION_WEIGHTS[name] / total)
    while len(plan) < count:
        plan.append(random.choices(names, weights=REGION_WEIGHTS.values())[0])
    random.shuffle(plan)
    return plan[:count]


def offline_trips(count):
    trips = []
    for region in region_plan(count):
        zones = OFFLINE_PLACES[region]
        zone = random.choices(list(zones), weights=[len(v) for v in zones.values()])[0]  # 한 여행은 한 권역 안에서만
        names = weighted_pick(zones[zone], random.randint(min(3, len(zones[zone])), min(5, len(zones[zone]))))
        places = []
        for name in names:
            ko, _, en = name.partition("|")
            places.append({"ko": ko, "en": en} if en else ko)
        trips.append({"region": region, "theme": random.choice(THEMES), "places": places})
    return trips


def gemini_trips(count, batch=20):
    trips = []
    plan = region_plan(count)
    while len(trips) < count:
        cities = plan[len(trips):len(trips) + batch]
        n = len(cities)
        lines = "\n".join(f"{i + 1}. {city}" for i, city in enumerate(cities))
        prompt = f"""너는 한국인 여행자를 위한 해외여행 앱의 가상 사용자 데이터를 만드는 도우미야.
서로 다른 가상의 여행자 {n}명이 하루 동안 다녀온 여행 경로를 만들어줘. 여행 i 의 도시는 아래 목록의 i 번째 도시여야 해.
{lines}

[조건]
- 실제 사람들처럼 유명한 장소는 여러 여행에 반복해서 나오고, 덜 알려진 곳은 가끔 나오게 해.
- 한 여행은 하루 동안 이동 가능한 범위여야 해: 같은 도시, 가능하면 같은 동네 안에서 3~5곳, 모든 장소가 서로 {int(DAY_TRIP_MAX_KM)}km 이내.
  (예: 도쿄는 아사쿠사권과 시부야권을 따로, 교토는 아라시야마와 기온을 따로, 파리는 몽마르트르권과 에펠탑권을 따로)
- 실제로 존재하는 장소만. ko 에는 한국에서 흔히 쓰는 한국어 이름, en 에는 구글 지도에서 검색되는 영어 또는 현지 공식 이름.
  국내 도시(서울·부산·제주)는 네이버 지도에서 검색되는 정확한 한국어 이름을 ko 에 쓰고 en 은 비워도 돼.
- 테마 예시: {', '.join(THEMES)}

[출력: 아래 JSON 형식만, trips 는 정확히 {n}개]
{{"trips": [{{"region": "도시명", "theme": "테마", "places": [{{"ko": "센소지", "en": "Senso-ji"}}, {{"ko": "도쿄 스카이트리", "en": "Tokyo Skytree"}}]}}]}}"""
        data, model = gemini_json(prompt, SSL_CONTEXT, temperature=1.0, timeout=120)
        batch_trips = [t for t in data.get("trips", []) if isinstance(t.get("places"), list) and len(t["places"]) >= 2]
        for i, trip in enumerate(batch_trips[:n]):
            if normalize_region(trip.get("region")) not in REGION_WEIGHTS:
                trip["region"] = cities[i]  # 목록에 없는 도시를 쓰면 계획한 도시로 고침
        trips.extend(batch_trips[:n])
        print(f"  Gemini({model}) 로 {len(batch_trips[:n])}개 생성 (누적 {len(trips)}/{count})")
        if not batch_trips:
            raise RuntimeError("Gemini 가 여행을 만들지 못했어요.")
    return trips


def geocode_trips(raw_trips, log=print):
    cache = {}
    result = []
    failed = set()
    dropped_far = 0
    for i, trip in enumerate(raw_trips, 1):
        region = normalize_region(trip.get("region"))
        places = []
        for entry in trip["places"][:6]:
            name, search = place_names(entry)
            if not name:
                continue
            key = f"{region}|{name}"
            if key not in cache:
                try:
                    cache[key] = geocode_place(name, SSL_CONTEXT, region, search)
                except Exception as error:  # 네트워크 오류 등
                    log(f"  ! '{name}' 검색 실패: {error}")
                    cache[key] = None
                time.sleep(0.08)  # 검색 API 초당 호출 제한 배려
            place = cache[key]
            if place and all(p["name"] != place["name"] for p in places):
                places.append(dict(place))
            elif not place:
                failed.add(f"{region} {name}")
        before = len(places)
        places = compact_subset(places)  # 하루에 못 도는 먼 장소는 뺌
        dropped_far += before - len(places)
        if len(places) >= 2:
            result.append({
                "id": f"sample-{i:03d}",
                "source": "ai-sample",
                "region": region,
                "overseas": is_overseas_region(region),
                "theme": clean_name(trip.get("theme")),
                "places": places,
            })
        if i % 10 == 0:
            log(f"  좌표 찾는 중... {i}/{len(raw_trips)}")
    if dropped_far:
        log(f"  하루 이동 거리({DAY_TRIP_MAX_KM:.0f}km)를 넘는 장소 {dropped_far}곳을 코스에서 뺐어요.")
    return result, failed


def sample_trip_count():
    return sum(1 for t in load_trips() if t.get("source") == "ai-sample")


def samples_up_to_date():
    """샘플이 있고, 지금 형식(해외 위주, 버전 SAMPLE_VERSION)으로 만들어졌는지."""
    return sample_trip_count() > 0 and load_sample_version() >= SAMPLE_VERSION


def generate(count=100, offline=False, force=False, ssl_context=None, log=print):
    """샘플 여행을 만들어 저장한다. 이미 최신 형식으로 있으면(force 가 아니면) 아무것도 하지 않는다."""
    global SSL_CONTEXT
    if ssl_context is not None:
        SSL_CONTEXT = ssl_context
    existing = sample_trip_count()
    if samples_up_to_date() and not force:
        log(f"샘플 여행 {existing}개가 이미 저장돼 있어서 새로 만들지 않았어요. (새로 만들려면 --force)")
        return False

    log(f"[1/3] 가상 여행 {count}개 만들기 (해외 약 80%, 국내 약 20%)")
    if offline:
        raw = offline_trips(count)
        log("  내장 장소 목록에서 무작위로 만들었어요.")
    else:
        try:
            raw = gemini_trips(count)
        except Exception as error:
            log(f"  Gemini 사용 실패: {error}")
            log("  → 내장 장소 목록으로 대신 만들어요. (Gemini 를 쓰려면 .env 의 GEMINI_API_KEY 확인)")
            raw = offline_trips(count)

    log("[2/3] 장소 좌표 찾기 (해외: 구글 장소 검색, 국내: 네이버 검색)")
    trips, failed = geocode_trips(raw, log)
    if len(trips) < max(10, count // 3):
        raise RuntimeError(f"좌표를 찾은 여행이 {len(trips)}개뿐이라 저장하지 않았어요. "
                           ".env 의 GOOGLE_MAPS_API_KEY(Places API 사용 설정)와 NAVER_CLIENT_ID/SECRET 을 확인하세요.")

    log("[3/3] data/trips.json 저장")
    user_trips = [t for t in load_trips() if t.get("source") == "user"]
    save_trips(trips + user_trips, sample_version=SAMPLE_VERSION)
    overseas = sum(1 for t in trips if t["overseas"])
    place_count = len({p["name"] for t in trips for p in t["places"]})
    log(f"완료! 여행 {len(trips)}개 (해외 {overseas} · 국내 {len(trips) - overseas}), 서로 다른 장소 {place_count}곳 "
        f"(기존 사용자 기록 {len(user_trips)}개 유지)")
    if failed:
        log(f"위치를 못 찾아 뺀 장소 {len(failed)}곳: {', '.join(sorted(failed)[:15])}{' ...' if len(failed) > 15 else ''}")
    return True


def main():
    import travel_route_server  # .env 를 읽고 인증서 검증 설정을 만든다

    parser = argparse.ArgumentParser()
    parser.add_argument("--count", type=int, default=100)
    parser.add_argument("--offline", action="store_true", help="Gemini 없이 내장 목록으로 생성")
    parser.add_argument("--force", action="store_true", help="이미 있어도 새로 만들기")
    args = parser.parse_args()
    try:
        generate(args.count, args.offline, args.force, ssl_context=travel_route_server.SSL_CONTEXT)
    except RuntimeError as error:
        sys.exit(str(error))


if __name__ == "__main__":
    main()
