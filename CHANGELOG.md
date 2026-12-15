# Changelog

All notable changes are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project follows
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- 읽기 전용 검사가 의존성을 내려받거나 작업 트리를 바꿀 수 있던 문제를 고쳤습니다: `go version`, `go env -json`, `go list`, `go mod tidy -diff`가 이제 `GOTOOLCHAIN=local GOPROXY=off GOSUMDB=off GOFLAGS=-mod=readonly`(`GO_INSPECT_ENV`)로 실행되어 툴체인·모듈 다운로드와 `go.mod`/`go.sum`/`go.work.sum` 쓰기를 원천 차단합니다. 로컬 모듈 캐시에 없는 의존성 때문에 목록화가 실패하면 다운로드하지 않고 `DEPENDENCY_NOT_CACHED` 구조화 진단을 반환합니다. 이 거래(사용자의 다른 `GOFLAGS`가 검사 중 덮어씌워짐)를 README/AGENTS에 문서화했습니다.
- 모든 테스트가 `t.Skip`된 실행이 통과로 보이던 문제: `go_test`/`go_validation_bundle`이 테스트 활동과 통과 근거를 분리해, 통과한 테스트가 하나도 없으면 `ok:false`와 `ALL_TESTS_SKIPPED` 진단을 반환합니다.
- 부분적이거나 잘린 `go test -json` 스트림이 완전한 근거로 채택되던 문제: JSON 파싱 오류 수(`parseErrors`), 패키지 종료 이벤트(`terminalPackages`), 미종료 패키지(`unterminatedPackages`)를 추적하고, 요청 패키지의 종료 이벤트 누락·잘림·해석 불가가 있으면 실행을 미완료로 보고 `INCOMPLETE_TEST_OUTPUT`으로 실패시킵니다. 모델을 읽지 못한 `go_test` 실행은 `SCOPE_UNVERIFIED`로 통과를 막습니다.
- `go list`가 종료 코드 0을 반환했지만 출력이 잘렸거나 JSON 객체가 깨진 경우 부분 목록을 성공으로 반환하던 문제: `parseJsonStreamDetailed`로 파싱 오류·미종료 객체를 감지해 `MODULE_LIST_INCOMPLETE`/`PACKAGE_LIST_INCOMPLETE` 구조화 실패로 반환하고, 그 목록을 범위 검증에 사용하지 않습니다.
- `go.mod`의 권장 `toolchain` 지시자가 필수 요구사항처럼 실행을 막던 문제: 설치된 버전보다 새 `toolchain`은 정보성 `note`(`GO_TOOLCHAIN_DOWNLOAD_AVOIDED`)로만 보고하고, 필수 최소 버전인 `go` 지시자 미충족(`GO_VERSION_UNSATISFIED`)만 실행을 막습니다.
- `go_build`/`go_check`의 `extraArgs`에 `-n` 드라이런 플래그가 있으면 아무것도 수행하지 않고 0으로 끝나 빌드/vet 통과로 보고되던 문제: 드라이런 플래그를 감지해 실행 전에 `DRY_RUN_FLAG_REJECTED`로 거부하고, 미리보기에서는 `DRY_RUN_NOT_EVIDENCE` 경고를 냅니다.
- TDD 체크포인트가 다른 패키지 디렉터리의 테스트를 이름 토큰만으로 연관시켜 통과시키던 문제: `checkGoTdd`가 프로덕션 파일과 테스트 파일이 같은 패키지 디렉터리에 있을 때만 연관으로 인정하며, 같은 패키지의 이름이 다른 테스트도 약한 연관으로 인정합니다.

### Changed

- `src/go/metadata.ts`를 책임 단위로 분리했습니다: CLI 목록화(`metadata.ts`), 모델·manifest 파싱·진단(`model.ts`), JSON 스트림 파서(`json-stream.ts`). `metadata.ts`는 기존 공개 export를 그대로 재노출합니다.
- `go_test`/`go_validation_bundle`의 응답 데이터에 `parseErrors`, `terminalPackages`, `missingTerminalPackages`, `unterminatedPackages`, `passingEvidence`, `allTestsSkipped`, `incomplete` 필드가 추가되었습니다. `go_validation_bundle`은 `go mod tidy -diff`를 오프라인·읽기 전용 환경으로 실행합니다.

## [0.1.0] - 2026-12-15

### Added

- `pi-go-helper` 확장 초기 릴리스: 공유 `pi-helper-core` envelope, 어댑터, 검증, 선택 계약 위에 만든 10개의 `go_*` 도구. 코어는 공개 `pi-helper-core@^0.2.0`을 의존성으로 사용하므로 CI가 레지스트리에서 설치하며 형제 체크아웃이 필요 없습니다.
- `src/go/toolchain.ts`: `go version`과 `go env -json`으로 툴체인을 검사합니다. 모든 검사 자식 프로세스는 `GOTOOLCHAIN=local`로 실행되어 `go.mod`의 `toolchain` 지시자가 툴체인을 내려받지 않습니다. `go.mod`의 `go`/`toolchain` 지시자와 `go.work`를 보고하고, 설치된 Go보다 새 버전을 요구하면 `GO_VERSION_UNSATISFIED`/`GO_TOOLCHAIN_DOWNLOAD_AVOIDED` 경고를 냅니다.
- `src/go/metadata.ts`: `go list -m -json all`과 `go list -json ./...`로 모듈/워크스페이스 모델(메인/의존 모듈, 패키지, 테스트 파일, import, 역의존성)을 만듭니다. `go.work` 감지, `vendor/`와 `go.sum` 존재 검사(`GO_SUM_MISSING`, `VENDOR_INCOMPLETE`, `VENDOR_PRESENT`), 패키지 오류(`PACKAGE_ERROR`)를 보고합니다.
- `src/go/dependencies.ts`: `go list` 패키지 import와 `go.mod` require를 비교해 누락/미사용 requirement를 **정보성**으로 보고하고, `go get`/`go mod tidy` 명령을 미리보기(CommandPreview)로만 제공하며 실행하지 않습니다. 안전하지 않은 import 경로는 제안 명령에서 제외합니다.
- `src/go/output.ts`: `go test -json` 이벤트 스트림 파서. 패키지/테스트 결과를 필드로 귀속시키고, 최상위 테스트만 집계하며, 하위 테스트 실패는 증거가 있는 leaf 테스트로 보고합니다. `ranTargets`, `noTestsRan`, `buildFailed`, `incomplete`, `file:line` 실패 정보를 만듭니다.
- `src/go/failure.ts`: go build/vet/test 오류 분류기. 정의되지 않은 식별자, 사용하지 않는 import/변수, 문법 오류, 누락 모듈(`no required module provides package`), `updates to go.mod needed`, `missing go.sum entry`, 툴체인 다운로드 필요, 패키지 없음, 테스트 실패를 분류하고 `GOROOT`/`GOMODCACHE` 프레임을 라이브러리로 표시합니다.
- `src/go/commands.ts`와 `src/go/risk.ts`: 인자 배열 명령 빌더(`go test -json -count=1`, `go build`, `go vet`, `go mod tidy -diff`, `go list`)와 Go 위험 규칙. `go test`/`go vet`/`go list`/`go env`/`go version`은 읽기 전용, `go build`/`go mod tidy`/`go get`/`go install`/`go generate`는 mutating입니다.
- `src/go/selection.ts`와 `src/go/adapter.ts`: `*_test.go` 테스트 분류, 프로덕션 `*.go`, 같은 패키지 디렉터리 연관성, 패키지 역의존성 확장, `expectedPackages`, `GO_SELECTION_SIGNALS`/`GO_TDD_SIGNALS`, `defineAdapter` id `go`.
- 도구: `go_environment`, `go_project_inspect`, `go_test_select`, `go_test`, `go_build`, `go_check`, `go_failure_diagnose`, `go_validation_bundle`, `go_tdd_checkpoint`, `go_completion_evidence`.
- 거짓 초록 감지: `ZERO_TESTS_RUN`, `SCOPE_INCOMPLETE`, `COMPILE_FAILED`, `INCOMPLETE_TEST_OUTPUT`, `TOOLCHAIN_DOWNLOAD_REQUIRED`, `GO_VERSION_UNSATISFIED`, `GO_TOOLCHAIN_DOWNLOAD_AVOIDED`, `GO_SUM_MISSING`, `VENDOR_INCOMPLETE`, `PACKAGE_ERROR`, `VET_FINDINGS`, `TDD_CHECKPOINT`, `NO_NARROWING`, `UNMATCHED_CHANGED_PATHS`, `PREVIEW_ONLY`.
- `go_validation_bundle`: `go mod tidy -diff` → `go build` → `go test -json -count=1` → 패키지 실행 범위 확인 → `go vet` 순서의 완료 게이트. 미리보기는 하위 프로세스를 시작하지 않으며, 실행은 `execute=true`와 대화형 확인이 필요합니다.
- 테스트 fixture와 회귀 테스트: 기본 모듈(루트 + `pkg/util` + `pkg/calc` 역의존성), zero-test 모듈, 컴파일 오류 모듈, 실패 테스트 모듈, 더 새 Go를 요구하는 모듈. Go가 없으면 Go 의존 테스트가 명시적으로 skip됩니다(`PI_GO_HELPER_NO_GO=1`로 강제 가능).
- `npm run docs:check`가 등록된 도구 스키마와 `docs/tools.md`를 대조하고, `npm run pack-check`가 배포 tarball 내용을 검증합니다.
