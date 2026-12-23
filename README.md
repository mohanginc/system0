Babestellar 업무처리 시스템

## 계정과 로그인

Node.js 24.7 이상에서 실행합니다. 계정이 없는 서버를 시작하면 DB 파일 옆에 `<DB 파일명>.setup-code.txt`가 생성됩니다. 서버 운영자만 읽을 수 있게 두고 1시간 안에 `/setup`에서 코드와 직접 정한 비밀번호로 최초 관리자를 만듭니다. 생성하거나 시간이 지나면 코드는 폐기됩니다. 계정을 만들기 전에 만료되면 서버를 재시작해 새 코드를 받습니다.

로그인은 `/login`에서 합니다. 비밀번호는 12~128자이며 Argon2id로 해시합니다. 로그인은 12시간 동안 유지됩니다. 이름 메뉴에서 비밀번호를 변경하면 다른 기기는 다시 로그인해야 합니다. 관리자는 이름 메뉴의 계정 관리에서 직원 계정과 디스코드 ID를 관리합니다. 직원 사용을 중지하면 로그인과 봇 접근이 차단됩니다.

판매 정산과 월별 교환 정산, 원가 관리, AI 호출 내역은 관리자만 이용합니다. 운영 전 디스코드 허용 목록의 사용자를 각 계정에 연결합니다. 공용 채널은 직원 권한으로 동작합니다. 관리자 조회가 필요하면 관리자만 읽을 수 있는 비공개 채널을 만들고 허용 목록에 추가한 뒤 `DISCORD_ADMIN_CHANNEL_ID`로 지정합니다. 계정 관리는 웹에서만 가능합니다.

## 운영자 DB 백업

서버 셸에서 DB 읽기 권한이 있는 운영자가 `node lib/backup.mjs <DB 파일> <전용 백업 폴더>`를 실행합니다. 백업 폴더는 앱과 동기화 폴더 밖에 미리 만듭니다. Linux에서는 실행자 소유의 권한 `0700` 폴더를, Windows에서는 운영자 계정만 접근하도록 NTFS 권한을 설정한 폴더를 사용합니다.

기존 평문 DB의 백업은 평문입니다. KMS로 암호화한 DB는 같은 설정으로 백업해야 하며, 백업도 암호화됩니다. 복구할 때는 `.sqlite`와 함께 생성된 `.sqlite-kms.json` 두 파일을 함께 복사하고 KMS 키에 대한 복호화 권한을 확인합니다. 기존 백업의 공유 권한과 보존 기한은 별도로 관리합니다.

### 로컬 암호화 검증

1. 동기화 폴더 밖에서 본인만 접근 가능한 폴더에 운영자 백업 복사본을 준비합니다. 실행 중인 DB 파일은 사용하지 않습니다.
2. Google Cloud ADC 로그인을 마치고 셸에 `SYSTEM0_DB_ENCRYPTION=kms`와 `SYSTEM0_KMS_KEY=projects/PROJECT/locations/LOCATION/keyRings/RING/cryptoKeys/KEY`를 설정합니다. CLI 명령은 셸의 환경 변수를 읽습니다. Google SDK와 gRPC 디버그 로그는 끕니다.
3. `node scripts/encrypt-database.mjs <단독백업.sqlite> <새파일.sqlite>`를 실행합니다. SQLite3 Multiple Ciphers의 SQLCipher 4 설정으로 변환하고 내용 대조 후 결과를 저장합니다. 변환은 원본을 유지합니다. 비정상 종료 시 원본 폴더의 `.system0-convert-*`에 평문 임시 파일이 남을 수 있습니다.
4. `DATABASE_PATH`를 새 파일로 지정합니다. 서버는 시작할 때 KMS로 DB 키를 복호화합니다. 원본 주문, 엑셀과 DB 파일은 KMS로 보내지 않습니다. 운영 복사본 실습은 외부 연동과 예약 작업을 끈 별도 실행 환경에서만 진행합니다.
5. `node --test test/database-encryption.test.mjs`로 키 오류와 WAL 복원을 점검합니다. `SYSTEM0_TEST_ENCRYPTED=1`을 설정하고 `node --test test/invoice-registered-dispatch.test.mjs`를 실행하면 가상 주문 흐름이 암호화된 임시 DB를 사용합니다.
