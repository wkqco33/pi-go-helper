# AGENTS.md — pi-go-helper 개발 가이드

글로벌 지침이나 루트 `AGENTS.md`보다 이 문서가 우선합니다(현재 세션의 사용자 직접 지시는 최우선). 패키지 매니저는 `npm`을 사용합니다.

## 적용 범위

`pi-go-helper`는 `pi-helper-core` 기반의 Go 개발 도구 pi 확장입니다. `go`가 설치되지 않은 환경에서도 확장 로드 시 예외를 던지지 않고 구조화된 오류를 반환해야 합니다.

## 구조

- `extensions/` — 도구 등록 진입점 및 도구 정의
- `src/core/` — `pi-helper-core` shim(`result.ts`, `version.ts`, `git.ts`)
- `src/go/` — `go list` 모듈/패키지 모델(`metadata.ts` CLI 목록화, `model.ts` 모델 조립, `json-stream.ts` JSON 스트림 파서), 테스트 실행·선별, `go test -json` 파서, `go vet`/실패 진단, TDD·완료 게이트 어댑터
- `skills/` — Go 개발 스킬
- `docs/tools.md` — 자동 생성되는 도구 파라미터/스키마 문서

## 구현 규칙

1. **코어 재구현 금지**: 응답 envelope, 범위 제한 실행기, TDD/완료 증거 게이트는 `pi-helper-core`를 그대로 사용하고, 어댑터 시그널·라벨만 주입하세요.
2. **툴체인 다운로드 금지**: 모든 `go` 자식 프로세스는 `GOTOOLCHAIN=local`로 실행하세요(`GO_COMMAND_ENV`). 검사와 빌드가 툴체인을 조용히 내려받지 않게 해야 합니다. `go.mod`의 `toolchain` 지시자는 권장 사항이므로 더 새 버전이어도 정보성 안내만 남기고 실행을 막지 마세요. 실행을 막는 것은 `go` 지시자(필수 최소 버전) 미충족뿐입니다.
3. **읽기 전용 검사 무변경**: 모델은 `go list -m -json all`/`go list -json ./...`로 읽고, `go mod tidy -diff` 외의 `go mod` 쓰기 명령을 실행하지 마세요. 의존성 수정 명령은 미리보기만 제공합니다. 모든 검사 명령(`go version`, `go env -json`, `go list`, `go mod tidy -diff`)은 `GOTOOLCHAIN=local GOPROXY=off GOSUMDB=off GOFLAGS=-mod=readonly`(`GO_INSPECT_ENV`)로 실행하세요. 이 때문에 로컬 모듈 캐시에 없는 의존성은 다운로드하지 않고 `DEPENDENCY_NOT_CACHED`로 실패하며, 사용자의 다른 `GOFLAGS`는 검사 중 덮어씌워집니다. 이 거래를 문서(README)에 유지하세요. `go list`가 종료 코드 0을 반환해도 출력이 잘렸거나 JSON 객체가 깨졌으면 부분 목록을 성공으로 쓰지 말고 구조화된 목록 실패로 반환하세요.
4. **안전한 실행 및 미리보기**: 사용자 입력을 셸 문자열에 보간하지 말고 인자 배열로 넘기세요. 상태를 바꾸는 작업(`go_build`, `go_test` 실행, `go_validation_bundle` 실행)은 미리보기(`ok: false`)가 기본이며 `execute: true` 옵트인과 확인이 필요합니다. `go build`/`go vet`에 `-n` 드라이런 플래그가 들어 있으면 아무것도 하지 않고 0으로 끝나므로 실행 전에 거부하세요.
5. **테스트 범위 투명성**: zero-test 실행, 전체 skip 실행, 패키지 누락, 빌드 실패, 잘렸거나 해석 불가한 테스트 스트림, 요청 패키지의 종료 이벤트 누락, 필터로 일부 패키지만 실행된 경우를 성공으로 위장하지 말고 명시적으로 진단하세요. 통과 근거는 실제 통과 테스트와 모든 요청 패키지의 종료 이벤트가 있을 때만 인정합니다.
6. **TDD 연관성**: Go 테스트는 해당 패키지 디렉터리만 검증하므로, 프로덕션 파일과 테스트 파일이 같은 패키지 디렉터리에 있어야 TDD 체크포인트를 통과시키세요(`checkGoTdd`).

## 검증 및 문서

```bash
npm install
npm run check      # test + typecheck + format:check + docs:check + pack-check
npm run docs       # 도구 설명·스키마·반환 형태 변경 시 docs/tools.md 재생성
```

- 도구 메타데이터·설명·스키마를 바꾸면 반드시 `npm run docs`를 실행하세요(`docs:check`가 `npm run check`에 포함됨).
- `go` 미설치 환경에서는 해당 테스트를 명시적으로 skip해야 하며, 조용히 통과시켜서는 안 됩니다. `PI_GO_HELPER_NO_GO=1`로 skip 경로를 검증할 수 있습니다.
- 커밋 전 `npm run check`를 통과해야 합니다. 커밋 메시지는 영어 Conventional Commits 접두사(`feat:`, `fix:`, `test:`, `docs:`, `chore:`) + 한국어 설명을 사용합니다.
