---
name: go-development
description: pi-go-helper를 활용한 Go 모듈 개발 워크플로. 툴체인/go.mod 지시자 점검, 모듈·패키지 모델과 의존성 비교, go test 실행 범위 검증, go vet/빌드 오류 진단, 테스트 선별, 완료 게이트 검증 시 사용합니다.
license: Apache-2.0
---

# pi-go-helper를 활용한 Go 모듈 개발 워크플로

원시 쉘 명령어(`go test`, `go vet`, `grep`)를 직접 실행하기 전에 Go 전용 도구를 우선 사용하세요.

## 조사 및 작업 순서 (Investigation order)

1. 툴체인 상태가 불확실할 때는 `go_environment`를 실행하세요. `go.mod`가 설치된 Go보다 새 버전을 요구하거나 `toolchain`을 지정하면 일반 `go` 명령은 툴체인을 내려받을 수 있습니다. 이 헬퍼는 모든 자식 프로세스를 `GOTOOLCHAIN=local`로 실행하므로, `GO_VERSION_UNSATISFIED`나 `GO_TOOLCHAIN_DOWNLOAD_AVOIDED`가 보이면 선언된 Go 버전을 설치하기 전에는 빌드/테스트 결과를 신뢰하지 마세요.
2. `go.mod`를 편집하기 전이나 모듈/워크스페이스 구성이 불확실할 때 `go_project_inspect`를 사용하세요. 모듈 경로, `go`/`toolchain` 지시자, `go.work`, require 목록, 패키지와 테스트 파일, import, 역의존성, `vendor/`와 `go.sum` 존재 여부를 보고합니다.
3. `MISSING_MODULE_REQUIREMENT`와 `UNUSED_GO_MOD_REQUIREMENT`는 **정보성 힌트**입니다. 생성 파일이나 빌드 태그 때문에 비교가 불완전할 수 있습니다. 미리보기로 제공되는 `go get`/`go mod tidy` 명령은 도구가 실행하지 않으므로, 실제로 필요하다고 확인한 뒤 사용자가 직접 실행하세요.
4. `GO_SUM_MISSING`이 warning이면 외부 의존성이 있는데 `go.sum`이 커밋되지 않은 상태입니다. `VENDOR_INCOMPLETE`은 `vendor/`는 있지만 `vendor/modules.txt`가 없다는 뜻입니다. `PACKAGE_ERROR`는 `go list`가 패키지 로드 오류(예: 누락 모듈)를 보고했다는 뜻입니다.
5. 소스 변경 후에는 `go_test_select`로 변경 파일을 패키지로 매핑하세요. Go 테스트는 패키지 디렉터리에 있으므로 결과는 **패키지 import 경로 집합**입니다. `affectedPackages`는 역의존성을 포함하므로 `go_test`의 `targets`로 그대로 쓰면 됩니다. `narrowed: false`는 모든 패키지가 영향받았다는 뜻입니다(`NO_NARROWING`).
6. 테스트 실행은 `go_test`를 사용하고 `execute=false`로 먼저 미리보기하세요. 도구는 항상 `go test -json -count=1`을 실행해 테스트 캐시 재생을 새 실행으로 보고하지 않습니다.
7. `go_test` 응답을 읽을 때는 `counts`만 보지 말고 `ranTargets`, `packages`, `missingPackages`, `noTestsRan`, `buildFailed`, `incomplete`를 함께 보세요. 실행 범위를 숨기지 않는 것이 이 도구의 존재 이유입니다.
8. `noTestsRan: true`이면 결과는 증거가 아닙니다(`ZERO_TESTS_RUN`). 테스트 파일이 없는 패키지는 `[no test files]`를 출력하고 종료 코드 0으로 끝나므로 통과로 오인하지 마세요. `-run` 필터로 일부 패키지만 실행하면 나머지 패키지가 `missingPackages`와 `SCOPE_INCOMPLETE`로 보고됩니다.
9. `buildFailed: true`이면 테스트 빌드가 실패해 어떤 테스트도 실행되지 않았습니다(`COMPILE_FAILED`). `incomplete: true`이면 `go test -json` 요약을 찾지 못한 것이므로(`INCOMPLETE_TEST_OUTPUT`) 어떤 결과도 신뢰하지 마세요.
10. 컴파일/정적 오류는 `go_check`(`go vet`)로 위치가 있는 finding을 받으세요. `GOROOT`/`GOMODCACHE` 아래 finding은 라이브러리 위치로 분류되어 `libraryFindingCount`에만 집계됩니다.
11. 실패 출력이 이미 있을 때는 `go_failure_diagnose`를 사용하세요. `undefined_identifier`, `unused_import`, `unused_variable`, `syntax_error`, `missing_module`, `updates_to_go_mod`, `go_sum_missing`, `toolchain_download_required`, `package_not_found`, `test_failure`로 분류하고 첫 프로젝트 프레임을 가리킵니다. `toolchain_download_required`는 설치된 Go보다 새 버전이 필요하다는 뜻이며, 헬퍼는 다운로드하지 않습니다.
12. `go.mod`/`go.sum`을 갱신해야 할 때는 도구가 대신 갱신하지 않습니다. `updates_to_go_mod`나 `go_sum_missing`이 보이면 사용자가 직접 `go mod tidy`를 실행하게 하세요. 일관성 검사가 필요하면 `go_validation_bundle`의 첫 단계인 `go mod tidy -diff`가 쓰기 없이 차이를 보고합니다.
13. 작업 완료를 보고하기 전에 `go_validation_bundle`(`go mod tidy -diff` → `go build` → `go test` → 실행 범위 → `go vet`)을 실행하고 `go_completion_evidence`로 근거를 확인하세요. `go_tdd_checkpoint`로 프로덕션 변경에 대응하는 `*_test.go` 변경이 있는지도 확인하세요.

## 안전 규칙 (Safety)

- `go_build`는 빌드 캐시에 쓰고 단일 main 패키지에서는 실행 파일을 만들 수 있으므로 `mutating`으로 분류됩니다. `execute: true` 없이는 미리보기만 반환하고, 실행 시에도 대화형 확인을 요구합니다. `execute=true`를 사용자 확인 없이 반복 실행하지 마세요.
- `go_test`와 `go_validation_bundle`의 실행은 빌드/테스트를 수행하므로 `execute: true` 옵트인과 확인이 필요하며, 미리보기는 하위 프로세스를 시작하지 않습니다.
- `go_environment`/`go_project_inspect`/`go_test_select`/`go_check`(미리보기)/`go_failure_diagnose`/`go_tdd_checkpoint`/`go_completion_evidence`는 읽기 전용입니다.
- 다음은 되돌릴 수 없는 작업으로 취급하세요: `go get`/`go mod tidy`/`go mod edit`(go.mod/go.sum 변경), `go install`(바이너리 설치), `go clean -modcache`(모듈 캐시 삭제), `git push --force`, `rm -rf`.
- 도구는 `go.mod`/`go.sum`/`go.work`를 쓰지 않습니다. 매니페스트 수정은 항상 명시적인 편집 도구로 수행하세요.
- 사용자 입력은 셸 문자열에 보간되지 않고 인자 배열로 전달됩니다.

## 해석 규칙 (Interpretation rules)

- `ok`는 도구의 **판정**이며 "도구가 실행됐다"는 뜻이 아닙니다. 검사 도구는 문제를 찾으면 도구 자체가 실패하지 않았어도 `ok: false`를 반환합니다. 조치 필요 여부는 `attention`으로 판단하세요: `ok: false`이거나 actionable 경고·오류가 있으면 `true`이며 `info`는 아닙니다.
- `ok: false`에는 항상 설명하는 진단이 함께 옵니다. 설명 없는 `ok: false`를 보면 도구 결함이므로 그대로 보고하세요.
- `PREVIEW_ONLY`는 실행되지 않았다는 뜻이며 통과가 아닙니다. 미리보기를 테스트 결과로 인용하지 마세요.
- `ranTargets`는 `go test -json`의 테스트 이벤트가 실제로 발생한 패키지입니다. 패키지 `pass` 이벤트만 있고 테스트 이벤트가 없으면 zero-test 실행입니다.
- `counts`는 최상위 테스트만 집계합니다. 하위 테스트는 부모 이벤트와 함께 발생하므로 모두 세면 하나의 실패가 둘로 보입니다. 실패 목록은 증거 출력을 가진 leaf 테스트를 유지합니다.
- `includedDocTests`는 Go에 존재하지 않습니다. 예제 테스트(`ExampleXxx`)는 일반 테스트 이벤트로 집계됩니다.
- `GO_VERSION_UNSATISFIED`/`GO_TOOLCHAIN_DOWNLOAD_AVOIDED`가 있으면 `go` 명령이 실행되지 않도록 조치하세요(선언된 Go 설치). 이 상태를 무시하고 `GOTOOLCHAIN=auto`로 우회하지 마세요.
- `MODULE_GRAPH_UNAVAILABLE`은 `go list -m all`이 실패해 `go list -m`으로 대체했다는 뜻이며 의존 모듈 목록이 완전하지 않습니다.
- `UNMATCHED_CHANGED_PATHS`는 변경 파일이 어떤 패키지에도 매핑되지 않았다는 뜻입니다(문서, 스크립트, 아직 없는 디렉터리). Go 소스 변경이 아니면 테스트 선별 대상이 아닙니다.
- `go_tdd_checkpoint`에서 Go 테스트는 같은 패키지 디렉터리에 있으므로 같은 패키지 매칭은 정상이지만 `weakAssociation: true`로 약한 근거임을 표시합니다. 다른 패키지의 테스트 변경은 연관성이 없다고 판정합니다.
- `go_failure_diagnose`가 `unknown`을 반환하면 출력이 어떤 패턴에도 맞지 않았다는 뜻이며, 원인을 지어내지 않습니다. `go test -json`이나 `go vet` 출력을 전달해 다시 시도하세요.
