"""기존 서버 코드에 적혀 있던 네이버 키를 .env 로 옮겨 주는 1회용 스크립트.

사용법 (huetrip 폴더에서):
    python3 setup_env.py

- backup_20261124/travel_route_server.py 에서 네이버 키 4개를 찾아 .env 에 추가합니다.
- 이미 .env 에 있는 항목(예: KAKAO_REST_API_KEY)은 건드리지 않습니다.
- 키 값은 화면에 출력하지 않습니다.
- 나중에 키를 재발급하면 .env 파일의 값만 바꾸면 됩니다.
"""
import os
import re

HERE = os.path.dirname(os.path.abspath(__file__))
BACKUP = os.path.join(HERE, "backup_20261124", "travel_route_server.py")
ENV_PATH = os.path.join(HERE, ".env")

PATTERNS = {
    "NAVER_CLIENT_ID": r'client_id\s*=\s*"([^"]+)"',
    "NAVER_CLIENT_SECRET": r'client_secret\s*=\s*"([^"]+)"',
    "NAVER_MAPS_KEY_ID": r'key_id\s*=\s*"([^"]+)"',
    "NAVER_MAPS_KEY": r'\bkey\s*=\s*"([^"]+)"',
}
COMMENTS = {
    "NAVER_CLIENT_ID": "# 네이버 개발자센터 검색 API (장소 자동완성) - developers.naver.com",
    "NAVER_MAPS_KEY_ID": "# 네이버 클라우드 Maps (자동차 경로 Directions) - console.ncloud.com",
}


def main():
    if not os.path.exists(BACKUP):
        raise SystemExit("백업 파일을 찾지 못했습니다: backup_20261124/travel_route_server.py")
    source = open(BACKUP, encoding="utf-8").read()

    existing = {}
    lines = []
    if os.path.exists(ENV_PATH):
        lines = open(ENV_PATH, encoding="utf-8").read().splitlines()
        for line in lines:
            if "=" in line and not line.strip().startswith("#"):
                key, value = line.split("=", 1)
                existing[key.strip()] = value.strip()

    added = []
    for name, pattern in PATTERNS.items():
        if existing.get(name):
            print(f"  이미 있음: {name}")
            continue
        match = re.search(pattern, source)
        if not match:
            print(f"  찾지 못함: {name} (직접 .env 에 입력해주세요)")
            continue
        lines = [l for l in lines if not l.startswith(name + "=")]
        if name in COMMENTS:
            lines += ["", COMMENTS[name]]
        lines.append(f"{name}={match.group(1)}")
        added.append(name)

    with open(ENV_PATH, "w", encoding="utf-8") as env_file:
        env_file.write("\n".join(lines).strip() + "\n")
    print("추가함:", ", ".join(added) if added else "없음")
    print("완료! 이제 python3 travel_route_server.py 로 서버를 실행하세요.")


if __name__ == "__main__":
    main()
