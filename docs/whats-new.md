# 버전별로 달라진 점

최신 버전부터 적었습니다. 자세한 내용은 버전 제목의 릴리스 안내에 있습니다. 설치한 플러그인을 올리는 방법은 [설치와 이전](rename.md#update)을 보세요.

**기존 결과가 달라질 수 있는 버전은 v0.9.0, v0.11.0, v0.12.1, v0.15.0, v0.16.0, v0.18.0, v0.18.1, v0.18.2, v0.18.3, v0.19.0**입니다. PostgreSQL 17 스키마는 v0.6.0부터 v0.17.0까지 바뀌지 않았고, v0.18.0에서 Full 키트의 스키마가 바뀌었습니다. v0.18.1부터 v0.21.0까지는 스키마를 바꾸지 않습니다.

## [v0.21.0](releases/v0.21.0.md)

모두 옵트인 기능이며 기본 출력, 기존 CBV 2.0 규칙 해시(`RULE_FILES`), PostgreSQL 17 스키마는 v0.20.0과 같습니다.

- **비신뢰 내보내기 검증·회복력 감사**: `contracts createChallenge`·`verifyChallenge`로 검증자 고정 규칙·파일 해시·가정 허용 목록과 다중 검증기 교차 행렬을 점검합니다([챌린지 검증](epcis.md#challenge)). `fold --verify-leak-free`와 `contracts resilienceAudit`으로 이중시점 미래 섭동 누수 없음과 단일 사건 삭제 단일 장애점(SPOF)을 감사합니다([회복력 감사](epcis.md#resilience)).
- **OCEL 2.0·UNTP DPP/DCC/Linkset·CBV 2.1·파티션 컷오버·이상 근거 귀속**: `contracts exportOcel2`·`auditOcel2`로 OCEL 2.0 JSON 내보내기와 구조 린트를 제공합니다([OCEL 2.0](epcis.md#ocel2)). `contracts verifyUntp`·`auditLinkset`과 `hash --cbv-version 2.1|compare`로 오프라인 UNTP DPP/DCC·RFC 9264 Linkset·CBV 2.1 초안 해시 차이를 점검합니다([UNTP·Linkset](signing.md#untp-dpp-dcc)). `contracts partitionCutoverAudit`으로 PG 17 파티션 타일링 컷오버를 증명하고([파티션 컷오버](epcis.md#partition-cutover)), `expectedEventCoverage`·`statusBasis`에 `--completeness-census`, `sensorTraceAnomaly`에 `--objective`, `--evidence-attribution`, `--known-anomalies`, 계측기 출처 `--format prov-json`을 더했습니다([이상 귀속](sensor-benchmark.md#v0210-attribution)).

## [v0.20.0](releases/v0.20.0.md)

모두 옵트인 기능이며 기본 출력과 PostgreSQL 17 스키마는 v0.19.0과 같습니다.

- **오프라인 폐기 목록·목격자 공동서명·SD-JWT 확장**: `contracts createStatusList`와 `--status-list`로 W3C Bitstring Status List v1.0을 오프라인 검증합니다([폐기 목록](signing.md#status-list)). `contracts witnessCheckpoint`와 `verifyTransparency --checkpoint --quorum --compare-checkpoint`로 C2SP 다중 목격자 쿼럼과 분기(split-view)를 점검합니다([투명성 로그](signing.md#log)). `dte sd-sign`·`sd-disclose`·`sd-verify`는 배열 원소 선택 공개(`--disclose-array-field`)와 보유자 키 바인딩(`kb+jwt`)을 지원합니다([SD-JWT](signing.md#sd-jwt)).
- **콜드체인 MKT·질량수지·대조 감사·분할 인도**: `sensorTraceAnomaly`에 `--mkt`, `--device-switch-audit`, `--dq-gate`를 더했습니다([센서 안내](sensor-benchmark.md#v0200-thermal)). `contracts massBalanceAudit`는 자동 보정 없이 `TransformationEvent` 질량 보존을 점검합니다([질량수지](epcis.md#mass-balance)). `partnerReconcile`·`snapshotRevisit`에 `--audit-resolution`, `trace`·`statusBasis`에 `--allow-split-handover`를 추가했습니다.

## [v0.19.0](releases/v0.19.0.md)

[상자와 낱개를 함께 실은 포장 기록](epcis.md#mixed-packing)에서 기재량이 상자 포함 합계인지 추가분인지 구분합니다. 수신 측이 직접 확인한 수량과 시간 오차가 출하량에 미치는 영향도 따로 살펴볼 수 있습니다.

## [v0.18.3](releases/v0.18.3.md)

팔레트에 실린 상자의 폐기 수량이 그 팔레트의 출하·투입·판매 수량에 다시 포함되는 결함을 고쳤습니다. 수량이 부족하면 묻고, 같은 시각의 기록이나 이후 다시 담은 물건은 종전처럼 읽습니다.

## [v0.18.2](releases/v0.18.2.md)

**v0.18.1에서 나빠진 것을 고쳤습니다.** 데이터베이스는 바꿀 것이 없습니다.

- **수량의 뜻을 알려 주는 옵션**: 공정 기록에 용기 번호와 함께 적은 수량이 함께 쓴 낱개인지 쓴 양의 전부인지 `--input-amount`로 한 번 알려 주면, 묻지 않고 셉니다. [수량의 뜻](epcis.md#input-amount)
- **로트의 남은 수량**: 번호만 적어 폐기한 용기, 생산 기록에 로트와 함께 나온 용기(SSCC, GRAI), 먼저 나간 상자를 공정에 다시 적은 이력에서 알리지 않고 틀리던 것을 고쳤습니다. [세는 법](epcis.md#lot-rest)
- **속도**: 로트나 상자를 수백 개 담은 용기를 여러 공정에 적은 이력의 추적이 v0.18.1에서 두세 배 느려졌습니다. 이제 번호만 적은 이력은 v0.18.0과 비슷하고, 수량까지 적은 이력도 v0.18.1보다 빠릅니다.
- **파일 점검**: 함수와 프로시저를 따로 셉니다. `REVOKE … ON ALL FUNCTIONS`로 프로시저까지 닫은 줄 알았던 프로젝트를 이제 지적하고, 까닭 없이 묻던 것을 줄였습니다. [통제 항목](controls.md)

## [v0.18.1](releases/v0.18.1.md)

**알리지 않고 틀리던 곳 셋을 고쳤습니다.** 새 기능은 없고 데이터베이스도 바꿀 것이 없습니다. 공정 기록 하나에 용기 번호와 로트 수량을 함께 적는다면 [옛 결과가 있을 때 할 일](releases/v0.18.1.md)을 먼저 보세요.

- **로트의 남은 수량**: 용기와 그 안의 수량을 함께 적은 공정 기록에서 쓴 양을 두 번 뺐습니다. 이제 두 값이 같으면 한 번만 빼고, 다르면 묻습니다. 쓰거나 수리한 용기를 다시 채운 이력도 맞게 셉니다. 용기 번호 옆에 함께 쓴 낱개만 적어 왔다면 적는 방법을 바꿔야 합니다. [세는 법](epcis.md#lot-rest)
- **파일 점검**: 소유자 권한으로 실행되는(`SECURITY DEFINER`) 함수가 있는 프로젝트에서, 프로그램 코드나 셸 스크립트가 모든 함수를 누구나 실행하게 열거나 함수의 `search_path`를 지우면 `check`가 통과시키지 않습니다. [통제 항목](controls.md)
- **`eventID`가 없는 사건**: 수량이 적혀 있고 해시로는 같지만 값이 다른 두 사건이 두 파일에 나뉘어 있어도 묻습니다. [EPCIS 안내](epcis.md)
- **설명**: 인용한 논문과 다르게 계산하는 센서 지표, `check`가 보는 트리거의 범위, `--fail-on-review`를 받는 명령의 목록을 바로잡았습니다.

## [v0.18.0](releases/v0.18.0.md)

**표준이 허용하는 문서를 더 많이 읽고, 수량으로 내보낸 로트를 데이터베이스에 적을 수 있습니다.** 쓰던 Full 데이터베이스에는 [이전 스크립트](upgrade-0.2.md#schema-018)를 실행하세요. 같은 파일을 넣어도 결과가 달라질 수 있으니 [옛 결과가 있을 때 할 일](releases/v0.18.0.md)을 먼저 보세요.

- **읽는 문서**: GS1의 제품 정보 필드(`cbvmda:`, `gs1:`), `eventID`가 없는 사건, 여러 겹인 확장 필드를 읽습니다. [EPCIS 안내](epcis.md)
- **검사**: `cbv validate`가 문서 머리, 더 많은 번호의 검사숫자, `cbvmda:` 이름을 봅니다. 통과하던 문서가 종료 코드 2로 끝날 수 있습니다. `validate`도 `alerts`를 내고, 잘못된 문서면 이유를 JSON으로 냅니다. [CBV 안내](cbv.md)
- **추적**: 경고 없이 `shipped: 0`이 나오던 경우를 더 찾아 묻습니다. 다른 회사의 장소에 있는 물건, 포장 기록이 없는 사내 번호의 팔레트, `RM-77`과 `rm77`처럼 표기만 다른 로트, 폐기한 뒤 다시 스캔된 물건입니다. 로트의 남은 수량은 고객이 폐기하거나 판 물건만큼 적게, 창고 입고를 `receiving`으로 적는 공장에서는 그만큼 많게 나왔는데 둘 다 고쳤습니다. 로트나 종류의 번호로만 적은 상자, 수량 목록에 적은 팔레트, 한글과 퍼센트로 다르게 적은 주소를 따라갑니다. 출하마다 사건에 적힌 목적지와 주문 번호가 나옵니다. [결과 읽는 법](results.md)
- **센서**: `sensorTraceAnomaly`에 허용 범위를 `--min`, `--max`로 주면 처음부터 벗어난 기록도 찾습니다. [결과 읽는 법](results.md)
- **데이터베이스**: 로트 출하를 적는 `mes.shipment_lots`, 설치한 날에서 24개월 뒤까지의 파티션, 수량이 나오는 회수 질의가 들어갔습니다. `trace --db`는 `--around`와 기간으로 읽을 범위를 줄입니다. [이전과 설치](upgrade-0.2.md)
- **현장 수집기**: 거절된 행을 이유와 함께 따로 두고 나머지를 계속 보냅니다. 다른 컴퓨터의 데이터베이스에 연결하려면 `sslmode=verify-full`이 필요합니다.
- **파일 점검**: `check`가 행 수준 보안을 켠 뒤에 만든 공장 테이블, 소유자의 권한으로 읽는 뷰, 대기 시간이 없는 SQLite 연결, `fsync = off`를 찾습니다. [통제 항목](controls.md)
- **기대 사건 수**: `expectedEventCoverage`가 다른 표기로 적힌 로트와 업무 단계도 세고, 읽지 못한 번호가 있으면 빠졌다고 하지 않습니다. [기록 완전성](expected-event-coverage.md)
- **v0.17.0의 선택 기능**: 일부만 보여 주는 서명, 두 기록 대조, 우연히 함께 나온 짝 가려내기, 제상 주기와 두 센서 견주기, PROV-JSON, 여러 문서 검사의 잘못을 고쳤습니다. v0.17.0으로 낸 결과가 있으면 [다시 할 일](releases/v0.18.0.md#v0170-options)을 보세요.

## [v0.17.0](releases/v0.17.0.md)

모두 옵트인 기능이며 기본 출력은 v0.16.0과 같습니다.

- **SD-JWT 선택적 공개**: `dte sd-sign`·`sd-disclose`·`sd-verify`로 발행자 Ed25519 서명을 깨뜨리지 않고 일부 필드만 가려 전달·검증합니다. [사용법](signing.md#sd-jwt)
- **센서 주기 제상·드리프트·PDRS·VUS**: `sensorTraceAnomaly`에 `--periodic-defrost`, `--method pdrs-linear`, `--cross-sensor-drift`를, 벤치마크에 클린룸 VUS-ROC/VUS-PR 지표를 더했습니다. [벤치마크](sensor-benchmark.md#v0170-sensor)
- **동시 출현 통계 통제**: `lotCooccurrence --null-control`이 `pairReadiness`, 시드 치환 귀무 분포, FAERS형 LLR을 보고합니다. [사용법](epcis.md#null-control)
- **다자·스냅샷 대조, PROV-JSON, SHACL-DS**: `contracts partnerReconcile`·`snapshotRevisit`, `--format prov-json`, `verify-shacl.py --dataset`을 추가했습니다. [대조 안내](epcis.md#reconcile) · [SHACL-DS](shacl-diagnostic.md#shacl-ds)

## [v0.16.0](releases/v0.16.0.md)

- 센서 식별 불명·구간 평균의 미채점 이유와 검토 필요성을 구분합니다. [센서 출처](sensor-benchmark.md#source-audit)
- GS1 공식 JSON Schema와 SHACL 진단 및 검사 대상 수를 분리합니다. [독립 진단](shacl-diagnostic.md)
- 선언된 예상 사건과 실제 읽은 원본 사건의 범위를 대조합니다. [기록 완전성](expected-event-coverage.md)

## [v0.15.0](releases/v0.15.0.md)

**읽지 못한 기록을 말없이 넘기던 곳을 고쳤습니다.** 같은 파일을 넣어도 결과가 달라질 수 있으니 [옛 결과가 있을 때 할 일](releases/v0.15.0.md)을 먼저 보세요.

- **추적과 회수 범위**: `departing`, `consigning`, 수량으로 적은 로트, 용기째 투입한 원료, 조립품에 붙인 부품을 셉니다. 확실하지 않으면 `alerts`에 이유를 적습니다. [결과 읽는 법](results.md)
- **해시**: 장소, 센서, 확장 필드가 든 사건도 표준 규칙대로 계산합니다. [해시](epcis.md#hash)
- **서명**: 서명이 맞는지, 기간 안인지, 누가 서명했는지 나눠 알립니다. `authenticated`를 보려면 `--key-owner`가 필요합니다. [사용법](signing.md#verify)
- **가리기**: 비밀값이 있어야 하고, 남겨도 되는 필드만 남깁니다. [사용법](signing.md#mask)
- **점검**: 다 확인하지 못했으면 통과가 아니라 `incomplete`이고 종료 코드 3입니다. 보는 곳이 늘어 지적이 새로 나올 수 있습니다. [읽는 법](controls.md)
- **자동화**: `trace`, `statusBasis`, `blastRadius`, `weightedBlastRadius`, `judgmentProfile`에 `--fail-on-review`를 붙이면 검토할 것이 있을 때 종료 코드 2로 끝납니다. v0.16.0부터 `sensorTraceAnomaly`, v0.17.0부터 `partnerReconcile`과 `snapshotRevisit`, v0.18.0부터 `lineageLeadTime`에도 붙일 수 있습니다. `contracts <이름> --help`가 옵션을 모두 보여 줍니다.

## [v0.14.1](releases/v0.14.1.md)

인용한 논문 번호 하나를 바로잡았습니다. 동작은 v0.14.0과 같습니다.

## [v0.14.0](releases/v0.14.0.md)

- **서명과 투명성 로그**: 봉투, 검증 기록, 판정, 임의의 JSON 파일에 Ed25519 서명을 붙이고 확인합니다. 기록이 나중에 바뀌지 않았음을 보이는 로그도 만듭니다. [사용법](signing.md)
- **단위 환산과 폐기 단위 점검**: `contracts convertUnit`은 같은 측정 유형 안에서만 환산합니다. `contracts auditUnit`은 폐기됐거나 삭제가 예정된 단위 코드를 찾습니다. [검토한 단위](cbv.md#unit-table)
- **온라인 센서 탐지**: `contracts sensorTraceAnomaly --method focus-online`은 측정값이 시간 순서로 들어오면 이미 낸 경보를 바꾸지 않습니다. 늦게 온 값은 예외입니다. `--interval-weighted`는 측정 간격이 고르지 않을 때의 평균을 냅니다. [시험 결과와 한계](sensor-benchmark.md)
- **상태의 근거**: `contracts statusBasis`는 출하·수령 상태가 직접 스캔에서 왔는지 포장 기록에서 추론한 것인지 나눠 보여 줍니다.

## [v0.13.0](releases/v0.13.0.md)

- `contracts evidenceCoverage`는 이 도구의 시험이 무엇과 대조한 것인지(표준 조항, 합성 자료, 심은 오류, 외부 표) 보여 줍니다.
- `contracts tableReport`는 어휘표와 단위표가 서로 맞는지 검사합니다. [읽는 법](cbv.md#evidence-tiers)

## [v0.12.1](releases/v0.12.1.md)

**`weightedBlastRadius`의 잘못된 계산을 고쳤습니다.** 포장·연결 관계를 원료 이동으로 계산하던 문제입니다. v0.12.0에서 저장한 결과와 판정은 원본으로 다시 계산하세요.

## [v0.12.0](releases/v0.12.0.md)

- `contracts weightedBlastRadius`는 영향 범위에 기여 비율을 더합니다. 단위가 섞였거나 앞 단계 기록이 없으면 비율을 지어내지 않고 `unknown`으로 둡니다. [읽는 법](cbv.md#weighted-lineage)
- `contracts judgmentProfile`은 판정할 때 고른 기준과 입력의 해시를 함께 남깁니다. `contracts judgmentStaleness`는 그 뒤에 입력이나 규칙이 바뀌었는지 확인합니다.

## [v0.11.0](releases/v0.11.0.md)

- **검증 기록(receipt)을 원본과 대조합니다.** `contracts verifyReceipt --file`은 검사를 다시 실행해 판정까지 비교합니다. **v0.10.0에서 만든 검증 기록은 기본으로 거절되므로 다시 발행하세요.** [읽는 법](cbv.md#receipt)
- `contracts withdrawalImpact`는 틀린 것으로 밝혀진 규칙에 기댄 옛 판정을 찾습니다. [쓰는 법](cbv.md#withdrawals)
- 규칙 코드에 오류를 심어 시험이 알아채는지 확인하는 `npm run verify:planted`를 더했습니다. [결과 읽기](cbv.md#planted-errors)

## [v0.10.0](releases/v0.10.0.md)

- `contracts conformanceSuite`는 문서마다 규칙 하나만 어긴 사례로 검사 규칙을 확인합니다.
- `cbv validate --receipt`는 어떤 규칙으로 판정했는지 해시로 남깁니다.
- `contracts blastRadius`는 회수 대상이 될 수 있는 물건을 포장과 변환 기록에서 찾습니다.

## [v0.9.0](releases/v0.9.0.md)

- **출하 판단의 근거를 보여 줍니다.** 저장 시각을 모르는 기록과 이중 포장을 `alerts`로 알립니다. [예제와 읽는 법](epcis.md#trace-evidence)
- **측정 유형과 단위가 맞지 않으면 CBV 검사가 오류를 냅니다.** 전압에 섭씨를 쓴 문서처럼 전에는 통과하던 것이 거부될 수 있습니다.
- 센서 분석은 측정이 끊긴 구간을 사이에 둔 비교를 하지 않습니다.

## [v0.8.0](releases/v0.8.0.md)

- `trace --lead-time`과 `contracts lineageLeadTime`은 투입부터 완성까지 걸린 시간을 기록된 시각으로 계산합니다.
- 센서와 동시 출현 분석에 결측과 이탈의 구분, 요약 봉투, 점수 보조 지표를 옵션으로 더했습니다. [옵션 설명](epcis.md#v080)

## [v0.7.0](releases/v0.7.0.md)

- `npm run benchmark:sensor`로 센서 탐지 방식을 합성 자료에서 비교합니다. [시험 자료와 지표](sensor-benchmark.md)

## [v0.6.0](releases/v0.6.0.md)

- `dl`은 EPC URN과 GS1 Digital Link를 서로 바꿉니다(16개 식별자 유형).
- `fold`와 `trace --as-of-record-time`은 "그 시점에 저장소가 알고 있던 것"으로 이력을 다시 만듭니다.
- `dte`는 사건을 UNTP DTE 봉투에 담고, 대조하고, 식별자를 가립니다.
- `contracts`에 동시 출현, 옛 식별자 대응, 조회 범위 표시, 센서 이상 네 가지를 더했습니다. [사용법](epcis.md#v060)

## v0.5.0 이하

[GitHub 릴리스 목록](https://github.com/Technoetic/EPCIS-CBV/releases)에서 확인하세요. 설치 이름이 `pg-traceability`였던 v0.3.1 이전에서 올리는 방법은 [설치와 이전](rename.md)에 있습니다.
