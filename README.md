Babestellar 업무처리 시스템

## 계정과 로그인

Node.js 24.7 이상에서 실행합니다. 계정이 없는 서버를 시작하면 DB 파일 옆에 `<DB 파일명>.setup-code.txt`가 생성됩니다. 서버 운영자만 읽을 수 있게 두고 1시간 안에 `/setup`에서 코드와 직접 정한 비밀번호로 최초 관리자를 만듭니다. 생성하거나 시간이 지나면 코드는 폐기됩니다. 계정을 만들기 전에 만료되면 서버를 재시작해 새 코드를 받습니다.

로그인은 `/login`에서 합니다. 비밀번호는 12~128자이며 Argon2id로 해시합니다. 로그인은 12시간 동안 유지됩니다. 이름 메뉴에서 비밀번호를 변경하면 다른 기기는 다시 로그인해야 합니다. 관리자는 이름 메뉴의 계정 관리에서 직원 계정과 디스코드 ID를 관리합니다. 직원 사용을 중지하면 로그인과 봇 접근이 차단됩니다.

계정 관리에서 한 계정에 디스코드 사용자 ID를 여러 개 연결하고 개별 해제할 수 있습니다. ID 하나는 한 계정에만 연결됩니다. 봇 허용 목록과 활성 계정 연결이 모두 필요하며 업무 이력에는 실제 요청자의 디스코드 ID도 남습니다. 계정 관리는 웹에서만 가능합니다.

공용 디스코드 채널은 관리자도 주문 수집·조회·수정, 포장·출고, 송장, 취소·교환 등 주문 업무만 처리합니다. 정산·원가·교환 입출금, 재고·추가 생산 수량 변경과 AI 호출 내역은 제외합니다. 관리자 조회는 관리자만 읽을 수 있는 비공개 채널을 허용 목록에 추가한 뒤 `DISCORD_ADMIN_CHANNEL_ID`로 지정합니다.

## 운영자 DB 백업

서버 셸에서 DB 읽기 권한이 있는 운영자가 `node lib/backup.mjs <DB 파일> <전용 백업 폴더>`를 실행합니다. 백업 폴더는 앱과 동기화 폴더 밖에 미리 만듭니다. Linux에서는 실행자 소유의 권한 `0700` 폴더를, Windows에서는 운영자 계정만 접근하도록 NTFS 권한을 설정한 폴더를 사용합니다.

기존 평문 DB의 백업은 평문입니다. KMS로 암호화한 DB는 같은 설정으로 백업해야 하며, 백업도 암호화됩니다. 복구할 때는 `.sqlite`와 함께 생성된 `.sqlite-kms.json` 두 파일을 함께 복사하고 KMS 키에 대한 복호화 권한을 확인합니다. 기존 백업의 공유 권한과 보존 기한은 별도로 관리합니다.

### 운영 정기 백업

- `system0-backup-daily.timer`는 한국 시간 02시, `system0-backup-monthly.timer`는 월말 23시 59분에 실행합니다. 예약을 놓치면 부팅 후 실행합니다. 일일·배포본은 30일, 월말본은 12개월 동안 보관합니다.
- **운영 배포 전** `sudo systemctl start system0-backup@deploy.service`를 먼저 실행합니다. 반환 코드와 `sudo journalctl -u system0-backup@deploy.service -n 10`에서 새 원격 백업 검증이 끝났는지 확인합니다. 자동 타이머와 배포 명령은 같은 잠금을 사용합니다.
- 서비스는 운영 KMS 설정과 `/etc/system0-backup.env`의 `SYSTEM0_BACKUP_DIR`, `SYSTEM0_BACKUP_BUCKET`을 사용합니다. 백업 전용 디렉터리는 root 소유 0700입니다. 각 tar에는 암호화된 DB와 `.sqlite-kms.json`만 들어 있습니다. 원격 권한은 새 객체 생성만 허용합니다. Cloud Storage에서는 daily/·deploy/에 30일, monthly/에 365일 수명 주기를 적용합니다. 삭제 후 7일간 소프트 삭제 사본이 남습니다.
- 실패 기록은 `journalctl -u 'system0-backup@*'`로 확인합니다. 전송·검증 실패 시 기존 사본은 유지됩니다. 같은 날 일일 작업을 다시 시작하면 이미 만들어 둔 사본을 재검증하여 업로드합니다. 최신 시점 사본이 필요하면 배포 전 명령을 사용합니다.
- 복구 시 권한이 있는 운영자가 보관본을 격리 폴더에 받아 객체 무결성과 파일 목록을 확인한 뒤 풉니다. 운영과 같은 KMS 키 설정으로 `node scripts/verify-archive.mjs <복구용.sqlite>`를 실행합니다. 원본 대조 시 두 번째 인자로 격리된 단독 평문 원본을 지정할 수 있습니다. 복구에는 DB와 KMS 메타데이터, 해당 키 버전의 복호화 권한이 모두 필요합니다. 운영 DB를 직접 열거나 덮어쓰지 않습니다.

### LLM 요청 기록

웹 관리자는 **AI 호출 내역 → 프롬프트 로그**에서 날짜별 요약을 확인하고, **점검 필요**로 의심 건과 실패·차단·종료 미확인 건을 모아 봅니다. **상세 보기**를 누르면 선택한 호출의 저장된 전송 내용을 읽고 열람자와 호출 번호를 업무 이력에 기록합니다. 목록에는 본문을 포함하지 않으며 직원 및 디스코드 요청은 관리자 채널에서도 차단합니다.

암호화된 DB를 쓰면 모델 전송 직전의 지침·입력·도구 정의·응답 형식을 `<DB 경로>.llm-prompts/YYYY-MM-DD.jsonl.enc`에 자동 기록합니다. 한국 날짜 기준 오늘을 포함해 7일을 보관하고 서버 시작 시와 매시간 기한이 지난 일별 파일을 정리합니다. DB 키에서 분리해 만든 로그 전용 키로 각 행을 암호화합니다. 평문 DB에서는 프롬프트 파일을 만들지 않습니다.

서버 운영자는 `DATABASE_PATH`, `SYSTEM0_DB_ENCRYPTION`, `SYSTEM0_KMS_KEY`와 복호화 권한이 있는 셸에서 아래 명령을 사용합니다. 실행 중인 DB는 열지 않습니다.

```sh
node scripts/read-llm-prompts.mjs YYYY-MM-DD
node scripts/read-llm-prompts.mjs YYYY-MM-DD --issues
node scripts/read-llm-prompts.mjs YYYY-MM-DD --id 123
```

- 기본 목록은 요청 경로, 업무, 호출 번호, 전송·종료 시각, 가드레일 정책과 버전, 결과 및 토큰 사용량을 보여줍니다. `requestId`는 업무 이력, `traceId`는 같은 디스코드 요청의 호출을 연결합니다.
- `--issues`는 검사 표식 누락, 전화·주소·출입번호 노출 의심, 자격 증명 가림, 요청 차단, 오류와 미종료 호출을 모아 보여줍니다. 서버 경고는 호출 번호와 유형만 남깁니다. 기록 실패 시 업무 처리는 계속되며 자동 검사에서 모든 누락을 찾을 수는 없습니다.
- CLI에서는 `--id`를 지정할 때만 해당 호출의 프롬프트를 표시합니다. 승인된 주소 검사·비교(`address_only`)와 탐지하지 못한 원문이 포함될 수 있으므로 출력물을 공유하지 않습니다. 차단된 요청 본문, HTTP 인증 정보, 모델의 암호화된 추론 데이터, 응답 본문은 기록하지 않습니다.

### 로컬 암호화 검증

1. 동기화 폴더 밖에서 본인만 접근 가능한 폴더에 운영자 백업 복사본을 준비합니다. 실행 중인 DB 파일은 사용하지 않습니다.
2. Google Cloud ADC 로그인을 마치고 셸에 `SYSTEM0_DB_ENCRYPTION=kms`와 `SYSTEM0_KMS_KEY=projects/PROJECT/locations/LOCATION/keyRings/RING/cryptoKeys/KEY`를 설정합니다. CLI 명령은 셸의 환경 변수를 읽습니다. Google SDK와 gRPC 디버그 로그는 끕니다.
3. `node scripts/encrypt-database.mjs <단독백업.sqlite> <새파일.sqlite>`를 실행합니다. SQLite3 Multiple Ciphers의 SQLCipher 4 설정으로 변환하고 내용 대조 후 결과를 저장합니다. 변환은 원본을 유지합니다. 비정상 종료 시 원본 폴더의 `.system0-convert-*`에 평문 임시 파일이 남을 수 있습니다.
4. `DATABASE_PATH`를 새 파일로 지정합니다. 서버는 시작할 때 KMS로 DB 키를 복호화합니다. 원본 주문, 엑셀과 DB 파일은 KMS로 보내지 않습니다. 운영 복사본 실습은 외부 연동과 예약 작업을 끈 별도 실행 환경에서만 진행합니다.
5. `node --test test/database-encryption.test.mjs`로 키 오류와 WAL 복원을 점검합니다. `SYSTEM0_TEST_ENCRYPTED=1`을 설정하고 `node --test test/invoice-registered-dispatch.test.mjs`를 실행하면 가상 주문 흐름이 암호화된 임시 DB를 사용합니다.
