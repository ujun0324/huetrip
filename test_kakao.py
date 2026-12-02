"""카카오 대중교통/도보 경로 API 연결 테스트.

사용법 (huetrip 폴더에서):
    python3 test_kakao.py

.env 파일의 KAKAO_REST_API_KEY 를 읽어서 서울시청 -> 종각역 경로를 조회하고,
응답 구조를 요약해서 출력합니다. 키 값 자체는 출력하지 않습니다.
"""
import json
import os
import ssl
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

HERE = os.path.dirname(os.path.abspath(__file__))

# 서울시청 -> 종각역 (경도 x, 위도 y)
START = (126.9779, 37.5665)
END = (126.9831, 37.5702)


def load_key():
    path = os.path.join(HERE, ".env")
    if not os.path.exists(path):
        raise SystemExit(".env 파일이 없습니다. huetrip 폴더에서 실행했는지 확인하세요.")
    with open(path, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if line.startswith("KAKAO_REST_API_KEY="):
                key = line.split("=", 1)[1].strip().strip('"').strip("'")
                if key:
                    return key
    raise SystemExit(".env 에 KAKAO_REST_API_KEY 값이 비어 있습니다. 키를 붙여넣고 저장(Cmd+S)했는지 확인하세요.")


def call(url, params, key):
    req = Request(url + "?" + urlencode(params), headers={"Authorization": f"KakaoAK {key}"})
    ctx = ssl.create_default_context()  # 인증서 검증을 켠 기본 설정
    try:
        with urlopen(req, timeout=10, context=ctx) as res:
            return res.status, json.loads(res.read().decode("utf-8"))
    except HTTPError as e:
        return e.code, e.read().decode("utf-8", "replace")
    except URLError as e:
        return None, str(e.reason)


def main():
    key = load_key()
    print(f"키 읽기 성공 (길이 {len(key)}자)\n")
    base = {"start_x": START[0], "start_y": START[1], "end_x": END[0], "end_y": END[1]}

    print("=== 1) 대중교통 경로 ===")
    code, data = call("https://dapi.kakao.com/v2/routing/publictraffic", base, key)
    print("HTTP", code)
    if isinstance(data, dict):
        print("status:", data.get("status"), "| properties:", data.get("properties"))
        for i, route in enumerate(data.get("routes", [])[:3]):
            p = route.get("properties", {})
            print(f"\n[경로 {i+1}] type={p.get('type')} 시간={p.get('totalTime')}초 "
                  f"거리={p.get('totalDistance')}m 환승={p.get('transfers')} 요금={p.get('fare')}")
            for s in route.get("steps", []):
                sp = s.get("properties", {})
                pts = len((s.get("path") or {}).get("points", []))
                vehicles = [v.get("name") for v in sp.get("vehicles", [])]
                stops = [st.get("name") for st in sp.get("stops", [])]
                print(f"  - {sp.get('type')}: {sp.get('time')}초, {sp.get('distance')}m, "
                      f"노선={vehicles}, 정류장 {len(stops)}개 {stops[:1] + stops[-1:]}, 좌표 {pts}개")
        with open(os.path.join(HERE, "sample_transit.json"), "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
        print("\n전체 응답을 sample_transit.json 에 저장했어요.")
    else:
        print("응답:", str(data)[:500])

    print("\n=== 2) 도보 경로 ===")
    code, data = call("https://dapi.kakao.com/v2/routing/walk", base, key)
    print("HTTP", code)
    if isinstance(data, dict):
        props = (data.get("route") or {}).get("properties", {})
        print("status:", data.get("status"), "| 시간:", props.get("totalTime"), "초 | 거리:",
              props.get("totalDistance"), "m")
        with open(os.path.join(HERE, "sample_walk.json"), "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
        print("전체 응답을 sample_walk.json 에 저장했어요.")
    else:
        print("응답:", str(data)[:500])


if __name__ == "__main__":
    main()
