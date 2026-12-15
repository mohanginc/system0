# 디스코드 주말 송장 실습

별도 워크트리에서 아래 명령을 실행합니다. 모델 설정 파일 경로는 OpenAI 설정이 있는 로컬 파일로 지정합니다.

```powershell
node scripts/discord-weekend-testbed.mjs --port 4184 --model-env '<OpenAI 설정 파일 경로>'
```

[실습 화면](http://127.0.0.1:4184/discord-practice)에서 가상 로젠 파일을 받고 화면에 나온 순서대로 요청합니다. 브라우저 화면은 실제 디스코드 메시지 처리기와 같은 로컬 업무 API를 사용합니다. 서버를 다시 시작하면 새 가상 DB와 파일이 생성됩니다. 등록된 실습 날짜는 화면 상단에서 확인합니다.

## Discord 앱에서 실습

별도 테스트 봇을 비공개 실습 서버에 초대합니다. Discord 개발자 포털에서 이 봇의 Message Content Intent를 활성화하고 실습 채널에서 메시지 보기·전송·첨부 권한을 부여합니다. 실습 전용 환경 파일은 저장소 밖에 둡니다. [Message Content Intent](https://docs.discord.com/developers/events/gateway#message-content-intent) · [Discord 채널 권한](https://docs.discord.com/developers/topics/permissions)

```dotenv
DISCORD_TEST_BOT_TOKEN=
DISCORD_TEST_GUILD_ID=
DISCORD_TEST_CHANNEL_ID=
DISCORD_TEST_USER_ID=
```

```powershell
node scripts/discord-weekend-testbed.mjs --port 4184 --model-env '<OpenAI 설정 파일 경로>' --discord-test-env '<실습 전용 Discord 설정 파일 경로>'
```

실습 화면에서 받은 엑셀을 실습 채널에 직접 첨부하고 “이 로젠 파일에서 송장 매칭만 해줘”라고 함께 적습니다. 일반 메시지로 처리하며 “방금 연결한 작업과 토요일 이월분까지 네이버 등록 상태를 확인해줘”, “미등록으로 확인된 네이버 주문만 등록용 엑셀로 보내줘”를 이어서 입력합니다. 가상 요청의 결과는 실습 화면에 연결된 송장 처리·출고보드에서 확인할 수 있습니다.


## 개발자 회귀 테스트

가상 주문으로 만든 격리 DB와 가상 네이버 응답을 사용하며, 자연어 요청에 대한 도구 선택은 실제 모델로 검증합니다.

```powershell
$env:SYSTEM0_TEST_AGENT_ENV = '<OpenAI 설정 파일 경로>'
node --test test/discord-weekend-model.test.mjs
```
