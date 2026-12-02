<p align="center"><img src="logo/hue-wordmark.png" alt="hue" width="260"></p>

<p align="center"><b>들를 곳만 적으세요. 순서는 HUE가 정할게요.</b><br>해외여행 경로 최적화 웹사이트</p>

---

## 어떤 서비스인가요?

여행지에서 들를 곳을 생각나는 순서대로 적으면, **출발지와 도착지는 그대로 두고 경유지를 가장 덜 돌아가는 순서로** 바꿔 지도에 이어 줍니다. 장소가 국내인지 해외인지 보고 알맞은 지도 서비스로 길을 찾아요.

- 시연 영상: [`HUE_시연영상.mp4`](HUE_시연영상.mp4) (46초, 파리 하루 코스)
- 발표 자료: [`HUE_발표.pptx`](HUE_발표.pptx)

## 주요 기능

| 기능 | 설명 |
|---|---|
| 방문 순서 최적화 | 경유지 8곳 이하는 분기한정법으로 모든 순서를 비교, 9곳 이상은 최근접 이웃 + 2-opt |
| 이동수단 비교 | 자동차·대중교통·도보 시간을 함께 계산해 가장 빠른 수단 추천 |
| 국내·해외 자동 전환 | 국내는 카카오·네이버, 해외는 구글로 경로 탐색 (지도 화면은 구글 지도로 통일) |
| 대중교통 상세 | 노선 색, 환승, 출발 시각, 요금 표시 |
| 여러 날 나누기 | 여행 일수를 고르면 하루 이동·머무는 시간이 고르게 되도록 나눔 (동적 계획법). 출발지는 숙소라서 매일 숙소에서 출발하고, 마지막 날이 아니면 숙소로 돌아옴 |
| 순서 직접 바꾸기 | 경유지를 끌어서 순서를 바꾸면 다시 계산하고, 최적보다 몇 분 더 걸리는지 표시 |
| 시간표 | 장소별 머무는 시간을 정하면 도착·출발 시각이 자동으로 이어짐 |
| 인기 코스 추천 | 여행 데이터에서 함께 많이 들른 장소를 분석해 지역별 하루 코스(장소 간 10km 이내) 추천 |
| 비슷한 코스 찾기 | 내가 만든 경로와 가장 비슷한 인기 코스를 찾아 빠진 장소를 한 번에 추가 |
| AI 추천 | 로그인하면 Gemini가 취향에 맞는 해외 코스를 자동으로 추천 |
| 공유·저장 | 링크로 경로 공유, Excel·PDF로 일정표 저장 |

## 기술 스택

- **화면**: HTML, CSS, JavaScript (프레임워크 없음), Google Maps JavaScript API
- **서버**: Python 표준 라이브러리 (`http.server`) — 별도 설치 패키지 없음 (`certifi`가 있으면 사용)
- **외부 API**
  - 국내: 네이버 지역 검색, 네이버 Directions(자동차), 카카오 모빌리티(대중교통·도보)
  - 해외: Google Places API (New), Google Routes API
  - AI: Google Gemini

## 실행 방법

```bash
# 1. 내려받기
git clone https://github.com/ujun0324/huetrip.git
cd huetrip

# 2. API 키 넣기
cp .env.example .env      # 그다음 .env 파일을 열어 키를 입력

# 3. 서버 실행
python3 travel_route_server.py
```

브라우저에서 **http://127.0.0.1:8000** 을 열면 됩니다.

> 추천 코스용 샘플 데이터(`data/trips.json`, AI가 만든 가상 여행 100개)는 저장소에 들어 있어서 처음 실행할 때 다시 만들지 않습니다. 새로 만들려면 `python3 generate_sample_trips.py --force`.

## 인터넷에 배포하기 (Render)

저장소에 `render.yaml` 이 들어 있어서 [Render](https://render.com) 에서 바로 올릴 수 있습니다.

1. Render 에 GitHub 계정으로 로그인 → **New → Blueprint** → 이 저장소 선택
2. 화면에 나오는 API 키 칸에 `.env` 의 값을 그대로 붙여 넣고 **Deploy**
3. 몇 분 뒤 `https://<서비스 이름>.onrender.com` 으로 접속

> 무료 플랜은 15분 동안 접속이 없으면 잠들고, 다시 깨어나는 데 1분쯤 걸립니다. 시연 전에 한 번 열어 두세요.
> 구글 지도 키에 웹사이트 제한(HTTP 리퍼러)을 걸어 두었다면 `https://<서비스 이름>.onrender.com/*` 도 추가해야 지도가 보입니다.

## 폴더 구조

```
huetrip/
├── travel-route.html        # 화면 (시작 화면 + 지도 화면)
├── app.js                   # 화면 동작: 검색, 순서 최적화, 지도 그리기, 여러 날 나누기 등
├── style.css                # 디자인, 반응형, 애니메이션
├── travel_route_server.py   # Python 서버: 정적 파일 + API 중계(키 보관)
├── recommend.py             # 인기 코스 분석, 로그인, Gemini AI 추천
├── generate_sample_trips.py # 가상 여행 100개 생성 (해외 80%, 국내 20%)
├── data/trips.json          # 추천 분석에 쓰는 여행 데이터
├── logo/                    # 로고 (SVG, PNG)
├── .env.example             # API 키 예시 (.env 는 올리지 않음)
├── HUE_발표.pptx             # 발표 자료
└── HUE_시연영상.mp4          # 시연 영상
```

## 보안

- 모든 API 키는 `.env` 파일에만 두고, 브라우저 코드에는 넣지 않습니다. `.env`는 `.gitignore`로 제외했어요.
- 외부 API와 통신할 때 SSL 인증서 검증을 켜 둡니다.
- 서버는 정해진 파일(`travel-route.html`, `app.js`, `style.css`, `favicon.ico`)만 공개합니다.
- 비밀번호는 PBKDF2로 해시해 저장하고, 사용자 정보 파일(`data/users.json`)은 저장소에 올리지 않습니다.

## 알려진 한계

- 일본 대중교통은 Google Routes API가 지원하지 않아, 해당 구간은 구글 지도 앱 링크로 안내합니다.
- 추천 데이터는 아직 실제 사용자가 아닌 AI가 만든 가상 여행입니다. 로그인 사용자의 기록이 쌓이면 함께 분석합니다.
