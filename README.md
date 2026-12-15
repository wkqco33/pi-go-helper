# pi-go-helper

[pi](https://github.com/earendil-works/pi) 코딩 에이전트용 Go 개발 도구 확장입니다.
공유 [`pi-helper-core`](../pi-helper-core) 계약 위에 만들어졌습니다.

이 헬퍼가 존재하는 이유는 하나의 측정된 실패 모드입니다: **아무것도 검증하지
않았는데 초록으로 보이는 Go 테스트 실행**. Go에서 테스트 파일이 없는 패키지는
`go test ./...`에서 `[no test files]`를 출력하고 종료 코드 0으로 끝나며,
`-run` 필터는 일부 패키지만 실행하면서도 전체 실행처럼 보입니다. `go.mod`가
설치된 버전보다 새로운 Go를 요구하면 `GOTOOLCHAIN=auto`가 툴체인을 조용히
내려받고, `go mod tidy`가 필요한 상태는 빌드 도중 `go.mod`를 바꿔 버립니다.
이 헬퍼는 그 모든 경우를 일급 진단으로 다룹니다.

## 도구

| 도구 | 무엇을 답하는가 |
|---|---|
| `go_environment` | 실제로 실행될 Go 툴체인(`go version`, `go env -json`, `GOROOT`/`GOMODCACHE`, `go.mod`의 `go`/`toolchain` 지시자, `go.work`)과 모듈 구성을 보고합니다. 검사는 항상 오프라인·읽기 전용 환경(`GOTOOLCHAIN=local GOPROXY=off GOSUMDB=off GOFLAGS=-mod=readonly`)으로 실행합니다. |
| `go_project_inspect` | `go list -m -json all`과 `go list -json ./...`로 모듈/워크스페이스 모델(패키지, 테스트 파일, import, 역의존성, `vendor/`, `go.sum`)을 읽고, import와 `go.mod` require를 비교합니다. `go get`/`go mod tidy`는 미리보기만 하고 실행하지 않습니다. |
| `go_test` | `go test -json -count=1`을 미리보기/실행하고 **실제로 실행된 범위**(`ranTargets`, 패키지별 결과, zero-test·전체 skip 실행, 잘린/해석 불가 스트림, 빌드 실패, `file:line`이 있는 실패)를 보고합니다. 요청한 모든 패키지의 종료 이벤트(pass/fail/skip)가 있어야 통과 근거로 인정합니다. |
| `go_test_select` | 변경 파일을 패키지 디렉터리와 역의존성 그래프로 매핑해 다시 실행할 패키지 집합을 선택합니다. |
| `go_check` | `go vet`을 실행하고 위치가 있는 finding을 `GOROOT`/`GOMODCACHE` 라이브러리 프레임과 구분해 요약합니다. `-n` 같은 드라이런 플래그가 있는 실행은 거부합니다. |
| `go_failure_diagnose` | go build/vet/test 출력에서 첫 번째 조치 가능한 오류(정의되지 않은 식별자, 사용하지 않는 import/변수, 문법 오류, 누락 모듈, `go.mod` 갱신 필요, 툴체인 다운로드 필요, 패키지 없음)를 분류하고 첫 프로젝트 프레임을 찾습니다. |
| `go_tdd_checkpoint` | 프로덕션 Go 변경에 **같은 패키지 디렉터리**의 `*_test.go` 변경이 함께 있는지 확인합니다. 디렉터리가 다르면 이름 토큰이 겹쳐도 연관으로 인정하지 않습니다. |
| `go_build` | `go build`를 미리보기/실행합니다(mutating, 명시적 옵트인과 확인 필요). `-n` 드라이런 플래그가 있는 실행은 거부합니다. |
| `go_validation_bundle` | 완료 게이트: `go mod tidy -diff`(오프라인·읽기 전용 일관성 검사) → `go build` → `go test -json -count=1` → 실행 범위·종료 이벤트 확인 → `go vet`. 전체 skip이나 잘린/미완료 테스트 스트림은 게이트 실패입니다. |
| `go_completion_evidence` | 보수적인 완료 보고서. 부분 실행은 경고가 아니라 blocker입니다. |

전체 파라미터 스키마는 [`docs/tools.md`](./docs/tools.md)에 생성되며 CI에서
검증됩니다.

## 감지 항목

| 코드 | 의미 |
|---|---|
| `ZERO_TESTS_RUN` | `go test`가 종료 코드 0으로 끝났지만 단일 테스트도 실행하지 않아 아무것도 증명하지 못했습니다. |
| `ALL_TESTS_SKIPPED` | 테스트가 실행되었지만 모두 skip되어 통과 근거가 없습니다. |
| `SCOPE_INCOMPLETE` | 요청한 패키지 중 일부가 테스트 결과를 만들지 않아, 통과한 실행이 요청 범위를 덮지 못했습니다. |
| `SCOPE_UNVERIFIED` | 패키지 목록을 읽지 못해 실행 결과를 요청 범위와 대조할 수 없습니다. |
| `COMPILE_FAILED` | 테스트 빌드가 실패해 어떤 테스트도 실행되지 않았습니다. |
| `INCOMPLETE_TEST_OUTPUT` | `go test -json` 스트림이 잘렸거나 해석 불가이거나 요청 패키지의 종료 이벤트가 없어 결과를 신뢰할 수 없습니다. |
| `DEPENDENCY_NOT_CACHED` | 오프라인·읽기 전용 검사 환경에서 로컬 모듈 캐시에 없는 의존성이 필요해 목록화가 실패했습니다. 다운로드하지 않고 진단만 반환합니다. |
| `PACKAGE_LIST_INCOMPLETE` / `MODULE_LIST_INCOMPLETE` | `go list`가 종료 코드 0을 반환했지만 출력이 잘렸거나 일부 JSON 객체가 깨져 완전한 목록으로 인정할 수 없습니다. |
| `DRY_RUN_FLAG_REJECTED` | `go build`/`go vet`에 `-n` 드라이런 플래그가 들어 있어 실행하지 않았습니다(아무것도 수행하지 않고 0으로 끝나므로 근거가 아님). |
| `TOOLCHAIN_DOWNLOAD_REQUIRED` | `go.mod`가 설치된 것보다 새 Go를 요구하며, 헬퍼는 `GOTOOLCHAIN=local`이라 다운로드 대신 실패합니다. |
| `GO_VERSION_UNSATISFIED` | `go.mod`의 `go` 지시자(필수 최소 버전)가 설치된 툴체인보다 높아 실행을 막습니다. |
| `GO_TOOLCHAIN_DOWNLOAD_AVOIDED` | `go.mod`의 `toolchain` 지시자(권장 버전)가 설치된 것보다 새롭다는 정보성 안내입니다. 다운로드하지 않고 설치된 툴체인을 사용하며 실행을 막지 않습니다. |
| `GO_SUM_MISSING` | 외부 의존성이 있는데 `go.sum`이 커밋되지 않았습니다(외부 의존성이 없으면 info). |
| `VENDOR_INCOMPLETE` | `vendor/`는 있지만 `vendor/modules.txt`가 없어 벤더 트리가 무시될 수 있습니다. |
| `PACKAGE_ERROR` | `go list`가 패키지 오류(예: 누락 모듈)를 보고했습니다. |
| `MISSING_MODULE_REQUIREMENT` | 패키지가 import하는 경로를 어떤 `go.mod` require도 제공하지 않습니다(info). |
| `UNUSED_GO_MOD_REQUIREMENT` | 직접 require가 어떤 패키지에서도 import되지 않습니다(info). |
| `VET_FINDINGS` | `go vet`이 프로젝트 finding을 보고했습니다. |
| `TDD_CHECKPOINT` | 프로덕션 변경에 관련 테스트 변경이 없습니다. |
| `NO_NARROWING` | 영향받는 패키지가 전체 패키지 집합과 같아 좁혀지지 않았습니다. |
| `UNMATCHED_CHANGED_PATHS` | 변경 파일이 어떤 패키지에도 매핑되지 않았습니다. |
| `MODULE_GRAPH_UNAVAILABLE` | `go list -m all`이 실패해 의존 모듈 목록이 불완전합니다. |
| `PREVIEW_ONLY` | 아무것도 실행하지 않았으므로 응답은 근거가 아닙니다. |

## 설치

```bash
pi install npm:pi-go-helper
```

`pi-helper-core`는 공개 패키지이며 `^0.2.0`으로 고정됩니다.

## 개발

```bash
npm install
npm test              # 단위·도구·fixture 회귀 테스트 (Go가 없으면 Go 의존 테스트는 skip)
npm run typecheck
npm run check         # test + typecheck + format + docs + pack
npm run docs          # docs/tools.md 재생성
```

Go가 필요한 테스트는 `go`를 사용할 수 없을 때 명시적으로 skip되며, 조용히
통과하지 않습니다. `PI_GO_HELPER_NO_GO=1`로 skip 경로를 강제할 수 있습니다.

## 설계 메모

- **툴체인 다운로드 금지.** 모든 자식 프로세스는 `GOTOOLCHAIN=local`로
  실행합니다. `go.mod`의 `go` 지시자(필수 최소 버전)가 더 새 Go를 요구하면
  조용히 내려받는 대신 이유를 보고하고 실패합니다. `toolchain` 지시자는
  권장 사항이므로 정보성 안내만 남기고 실행을 막지 않습니다.
- **검사는 오프라인·읽기 전용.** `go version`, `go env -json`, `go list`,
  `go mod tidy -diff`는 `GOTOOLCHAIN=local GOPROXY=off GOSUMDB=off
  GOFLAGS=-mod=readonly`로 실행합니다. 따라서 검사 중에는 모듈을 내려받거나
  `go.mod`/`go.sum`/`go.work.sum`을 고쳐 쓰지 않습니다. 대신 로컬 모듈 캐시에
  없는 의존성이 필요하면 목록화가 `DEPENDENCY_NOT_CACHED`로 실패합니다 — 이는
  의도된 거래입니다: 먼저 사용자가 `go mod download` 등으로 의존성을 준비해야
  하며, 헬퍼는 네트워크나 작업 트리를 조용히 바꾸지 않습니다. 사용자의 다른
  `GOFLAGS`(예: `-tags`, `-mod=vendor`)는 검사 중 덮어씌워집니다.
- **모델은 `go list`에서 온다.** 모듈 그래프는 `go list -m -json all`,
  패키지·import·테스트 파일은 `go list -json ./...`가 권위입니다. go.mod는
  `require` 목록과 `// indirect` 표시를 얻을 때만 직접 파싱합니다. `go list`가
  0으로 끝나도 출력이 잘렸거나 JSON 객체가 깨졌다면 부분 모델을 성공으로
  돌려주지 않고 목록 실패로 보고합니다.
- **읽기는 파일을 바꾸지 않는다.** `go mod tidy -diff`는 쓰기 없이
  `go.mod`/`go.sum` 불일치를 보고하고, 의존성 수정 명령은 미리보기만 제공합니다.
- **테스트 캐시 비활성화.** `go test`는 항상 `-json -count=1`로 실행되어
  캐시 재생이 새 실행으로 보고되지 않습니다. 통과 근거는 요청한 모든 패키지의
  종료 이벤트가 있고 실제로 통과한 테스트가 있을 때만 인정하며, zero-test·전체
  skip·잘린 스트림은 `ok:false`입니다.
- **드라이런 거부.** `go build`/`go vet`에 `-n`이 들어 있으면 아무것도 하지
  않고 0으로 끝나므로 실행 전에 거부합니다.
- **코어가 envelope를 소유한다.** 도구는 `pi-helper-core` 형태를 반환하며
  `ok`/`attention`을 재정의하지 않습니다. `test/helpers/harness.ts`가 도구
  경계에서 그 계약을 검증합니다.

## 릴리스

`package.json` 버전을 올리고 CHANGELOG 항목을 옮긴 뒤 `v<version>` 태그를
푸시합니다. 배포 워크플로가 태그와 패키지 버전이 일치하는지 확인하고 npm
provenance와 함께 배포합니다. `pi-helper-core`와 같은 제약으로, 새 패키지의
**첫** 배포는 신뢰 배포를 사용할 수 없으므로 한 번은 수동으로 올린 뒤 신뢰
배포자를 설정해야 합니다.

## 라이선스

Apache-2.0.
