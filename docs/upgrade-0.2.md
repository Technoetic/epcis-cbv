# EPCIS & CBV 제조 계보와 기존 변환 어댑터

이 문서는 v0.2.0에 도입한 MES 계보와 매핑 동작을 설명합니다. v0.3.0에서 추가한 **다섯 유형 일반 수집**, 표준 조회와 이전 순서는 [EPCIS 안내](epcis.md)를 먼저 읽으세요. v0.18.0에서 바뀐 로트 출하, 월별 파티션, 감사 범위와 Superuser 없는 설치도 여기에 적었습니다.

## 선택할 변경 경로

| 현재 상태 | 적용 방법 |
|---|---|
| 새 Full DB | [install.sql](../kits/full/install.sql)로 월별 파티션과 업무 테이블 15개, 수신·EPCIS 테이블 3개, 감사 테이블 2개를 만듭니다. Superuser 계정이 없으면 [설치 조건](#managed)을 먼저 확인합니다. |
| 표준 Full v0.1.0 | [이전 스크립트](../kits/full/migrations/from_0_1_0.sql)를 복구한 사본에서 먼저 실행합니다. 수집기와 조회 파일도 같은 버전으로 맞춥니다. |
| 기본 Full v0.2.0 | [이전 스크립트](../kits/full/migrations/from_0_2_0.sql) 하나로 v0.18.0 스키마까지 옮깁니다. EPCIS 이력의 이전 기준은 [v0.3.0 이전 안내](epcis.md#upgrade)에 있습니다. |
| 기본 Full v0.3.0부터 v0.17.x까지 | [이전 스크립트](../kits/full/migrations/from_0_3_0.sql)를 실행합니다. 이 구간의 배포판은 SQL이 같습니다. [바뀌는 내용](#schema-018)을 먼저 읽으세요. |
| 수정한 Full 스키마 | 기존 역할·소유자, 정책, 트리거, 열 이름과 자료형을 비교합니다. 사용자 변경을 보존한 이전 계획을 검토합니다. |
| 기존 Lite | 스키마 변경은 없습니다. [질의 파일](../kits/lite/sql/queries)만 교체하고 조회 기준을 확인합니다. 로트 출하 수량을 보려면 `SHIP` 이벤트의 [속성](#lite-ship)도 맞춥니다. |

플러그인 업그레이드와 데이터베이스 이전은 별개입니다. 이전에 생성한 프로젝트는 새 디렉터리에 스캐폴드한 뒤 차이를 검토하세요. 기존 프로젝트에 `--force`를 실행하면 현장 설정을 덮어쓸 수 있습니다.

### 새 Full 데이터베이스

명령 예시는 저장소 루트에서 실행합니다. DB 역할을 만들거나 변경하므로 먼저 격리된 PostgreSQL 17 시험 클러스터에서 설치 관리자 계정으로 검증합니다. 운영 도구와 포트, 인증서는 별도 구성합니다.

```text
createdb pgtrace_demo
psql -X -v ON_ERROR_STOP=1 -d pgtrace_demo -f kits/full/install.sql
# 다음 명령은 합성 시험 데이터가 필요한 빈 데모에서만 실행합니다.
psql -X -v ON_ERROR_STOP=1 -d pgtrace_demo -f kits/full/sql/07_demo_seed.sql
```

월별 파티션은 **설치한 날을 기준으로 2개월 전부터 24개월 뒤까지** 만듭니다. 경계는 세션 시간대와 관계없이 항상 UTC 월 초입니다. 파티션은 저절로 늘어나지 않으므로 [매일 도는 작업](#partitions)을 등록하세요. `pg_partman` 구성은 설치 파일에서 `02_partitions_native.sql` 한 줄을 `02_partitions_partman.sql`로 교체해 별도 시험합니다. 두 경로에 모두 `02_partition_functions.sql`과 `02_integrity.sql`이 필요합니다.

<a id="partitions"></a>

### 월별 파티션 유지

[partition_maintenance.sql](../kits/full/ops/partition_maintenance.sql)은 앞으로 24개월 가운데 빠진 달을 만들고 남은 기간을 Prometheus 형식으로 출력합니다. 만들 달이 없으면 아무것도 바꾸지 않으므로 매일 실행해도 됩니다. [systemd 타이머](../kits/full/ops/partition-maintenance.timer)와 cron 한 줄 예시가 함께 있습니다.

| 알림 | 조건 | 처리 |
|---|---|---|
| `TracePartitionsEndSoon` | 파티션이 준비된 기간이 60일 미만 | 작업이 도는지 확인하고 `SELECT * FROM trace.add_month_partitions(24);`를 실행합니다. |
| `TraceDefaultPartitionHoldsRows` | 기본 파티션에 행이 있음 | 라인이 한가할 때 `SELECT * FROM trace.drain_default_partitions();`로 해당 월의 파티션에 옮깁니다. |
| `TracePartitionCheckMissing` | 이틀 넘게 작업 결과가 없음 | 타이머와 node_exporter의 textfile 수집 경로를 확인합니다. |

q07의 마지막 결과에서도 같은 값을 볼 수 있습니다. `drain_default_partitions`는 최근 5년과 앞으로 2년 안의 행만 옮깁니다. 시계가 틀린 장비가 보낸 1970년 같은 행은 옮기지 않고 `remaining_rows`로 셉니다. 다른 기간은 `(시작일, 종료일)`로 지정합니다. 행이 많으면 옮기는 동안 두 테이블의 수집이 기다립니다. `pg_partman`을 쓰는 테이블에는 이 함수들이 오류로 멈춥니다.

<a id="managed"></a>

### Superuser 없이 설치

관리형 PostgreSQL처럼 Superuser를 쓸 수 없으면 `CREATEROLE` 권한이 있고 대상 데이터베이스를 소유한 로그인으로 같은 `install.sql`을 실행합니다. 조건이 모자라면 역할이나 테이블을 만들기 전에 이유를 말하고 멈춥니다. `pgcrypto`와 `btree_gist`를 그 로그인이 만들 수 있어야 합니다. PostgreSQL 17 배포판에서는 신뢰된 확장이라 가능합니다. 이미 설치된 `pgcrypto`는 `public` 스키마에 있어야 합니다.

같은 서버의 다른 데이터베이스에 이 키트가 이미 있으면 역할도 이미 있습니다. 그때는 역할 관리자가 설치 로그인에 `GRANT 역할 TO 로그인 WITH ADMIN OPTION`을 실행해야 합니다. 설치가 멈추면서 필요한 역할 이름을 알려 줍니다.

다음 네 가지는 `WARNING`으로 알리고 건너뜁니다. 추적, 회수, 공장 분리와 감사 원장은 이 항목 없이도 동작합니다.

| 건너뛴 항목 | 없으면 | 대신 할 일 |
|---|---|---|
| `pg_stat_statements` · `pgstattuple` 확장 | 느린 질의와 색인 팽창을 볼 수 없습니다. | 제공자의 관리 화면이나 관리자 계정으로 켭니다. |
| `postgres_exporter`의 `pg_monitor` | 다른 사용자의 질의와 복제 상태가 빠집니다. | 관리자가 부여하거나 제공자의 모니터링을 씁니다. |
| `pgbouncer.user_lookup` | PgBouncer가 DB에서 비밀번호를 찾지 못합니다. | `userlist.txt` 또는 제공자의 풀러를 씁니다. |

이 경로에서는 `trace_ri_guard`에 `BYPASSRLS`를 줄 수 없어 같은 범위의 정책으로 대신합니다. 설치 로그인에는 모든 공장을 보는 정책이 생기므로 앱이 이 로그인을 쓰면 안 됩니다. `pg_partman` 구성은 Superuser로 설치합니다. [기존 DB의 이전](#schema-018)에는 더 넓은 권한이 필요하므로, 이 경로로 설치한 로그인만으로는 실행할 수 없습니다.

### 기존 Full 데이터베이스

1. 파일 백업과 DB 백업을 확보하고 복구를 시험합니다. 수집기와 쓰기 작업을 멈춥니다. SQLite 대기열은 WAL을 포함해 보존합니다. v0.1.0 수집기가 남긴 행에 UTC 오프셋이 없는 시각이 있으면 새 수집기는 그 행만 `rejected`로 옮기고 나머지를 보냅니다. 원천 시각을 확인해 [고친 뒤 다시 넣습니다](#rejected).
2. 공장별 공정 키 또는 측정 UUID가 여러 번 사용됐는지 확인합니다. 동일 키의 여러 행에서 어느 기록을 살릴지는 현장에서 판정합니다. 스크립트는 자동 삭제나 임의 병합을 하지 않습니다.
3. 표준 `archive` 스키마의 분리된 월별 파티션까지 수신 기록을 만듭니다. 외부 파일 저장소에만 있는 과거 데이터는 접근할 수 없습니다. 재전송 허용 기간 안의 외부 키는 별도로 대조하고 보관 기록에서 수신 이력을 복구한 뒤 전송을 재개하세요.
4. 이전 스크립트는 하나의 트랜잭션에서 실행합니다. 실행 권한, 잠금 시간, 확인과 되돌리기는 [아래](#schema-018)에 있습니다. 다음은 v0.1.0에서 옮기는 예입니다. 전체 이력 검사와 수신 기록 적재에 시간과 저장 공간이 더 필요합니다.

```text
psql -X -v ON_ERROR_STOP=1 -d pgtrace_restored -f kits/full/migrations/from_0_1_0.sql
```

```sql
-- 관리자 검증 예시
SELECT plant_id, stream, count(*) FROM trace.ingest_receipts GROUP BY 1, 2 ORDER BY 1, 2;
SELECT count(*) AS legacy_bad_gtin FROM master.items WHERE NOT mes.valid_gtin14(gtin14::text);
-- 기존 오류를 원천과 대조한 후 0건일 때 실행합니다.
ALTER TABLE master.items VALIDATE CONSTRAINT ck_items_gtin14_check_digit;
```

<a id="schema-018"></a>

### v0.18.0 스키마로 이전

지금 DB에 맞는 파일 **하나만** 실행합니다. 어느 파일을 쓰든 v0.18.0 스키마까지 한 번에 옮깁니다. 버전을 모르면 이 질의로 확인하세요.

```sql
SELECT to_regclass('trace.ingest_receipts') IS NOT NULL AS since_0_2_0,
       to_regprocedure('trace.capture_epcis(integer,jsonb,text)') IS NOT NULL AS since_0_3_0,
       obj_description('trace'::regnamespace, 'pg_namespace') AS schema_version;
```

| 질의 결과 | 지금 DB | 실행할 파일 |
|---|---|---|
| `f`, `f` | v0.1.0 | [from_0_1_0.sql](../kits/full/migrations/from_0_1_0.sql) |
| `t`, `f` | v0.2.0 | [from_0_2_0.sql](../kits/full/migrations/from_0_2_0.sql) |
| `t`, `t`, `schema_version`이 비어 있음 | v0.3.0부터 v0.17.x까지 | [from_0_3_0.sql](../kits/full/migrations/from_0_3_0.sql) |
| `t`, `t`, `… database schema 0.18` | 이미 옮긴 DB | 없음 |

맞지 않는 파일은 아무것도 바꾸지 않고 오류로 멈춥니다. `from_0_3_0.sql`은 이미 옮긴 DB에서 다시 실행해도 되고, 이때 바뀌는 것은 새로 필요해진 월별 파티션뿐입니다.

**실행 권한:** Superuser로 실행합니다. v0.1.0의 DB는 Superuser만 옮길 수 있습니다. v0.2.0부터는 `BYPASSRLS`가 있고 `trace_owner`와 `trace_ri_guard`의 구성원인 역할로도 됩니다. 모자라면 아무것도 바꾸지 않고 시작할 때 멈추며 필요한 `GRANT`를 알려 줍니다.

**순서**

1. DB를 백업하고, 같은 시점의 수집기 SQLite 대기열을 WAL 파일까지 복사합니다. 서버가 확인한 행은 대기열에서 지워지므로 둘은 짝이 맞아야 합니다.
2. 백업을 다른 DB로 복구해 이전 스크립트를 실행하고, 걸린 시간과 `WARNING`을 적습니다.
3. **예약해 둔 질의의 사본을 찾습니다.** 감사 원장 검사 `q06`을 cron이나 모니터링에 복사해 두었다면 그 작업을 멈추고, 4번 바로 뒤에 v0.18.0의 `q06`으로 바꿉니다. 예전 `q06`은 이전한 뒤에 쓰인 감사 행을 **모두 훼손된 행으로 알립니다.** 새 행의 해시 규칙이 다르기 때문이며, 실제로 훼손된 것은 아닙니다.
4. 운영 DB의 앱과 수집기를 멈추고 이전 스크립트를 실행한 뒤 아래 표로 확인합니다. 정지 시간은 2번에서 잰 시간으로 정합니다.
5. 질의 파일, 예약해 둔 사본, 수집기와 [파티션 작업](#partitions)을 v0.18.0으로 교체한 뒤 앱과 수집기를 다시 켭니다.

질의 파일을 먼저 바꾸면 안 됩니다. 새 질의 파일은 q05를 빼고 모두 옮기지 않은 DB에서 오류로 멈춥니다. v0.3.0의 질의 파일은 옮긴 DB에서도 실행되지만 로트로 나간 출하와 `ALERT`를 보여 주지 않고, `q06`은 새 감사 행을 훼손으로 잘못 알립니다.

```text
psql -X -v ON_ERROR_STOP=1 -d pgtrace_restored -f kits/full/migrations/from_0_3_0.sql
```

**잠금:** 잠금 하나를 10초 넘게 기다리면 스크립트가 오류로 멈춥니다. 10초는 기다리는 시간의 한도이고 잠그는 시간의 한도가 아닙니다. 업무·추적·감사 테이블은 스크립트가 끝날 때까지 잠겨 읽기와 쓰기가 모두 기다립니다. 회수 조회도 기다리므로 작업 시간을 미리 알리세요. 걸리는 시간은 출하·시리얼·로트의 행 수와 기본 파티션에 쌓인 행 수에 따라 다릅니다.

**확인:** 화면에 나오는 `NOTICE … already exists, skipping`과 `NOTICE … does not exist, skipping`은 정상입니다. `WARNING`은 모두 읽고 처리합니다.

| 실행할 것 | 정상일 때 |
|---|---|
| 위의 버전 질의 | `schema_version`이 `EPCIS & CBV Full kit, database schema 0.18`입니다. |
| [감사 원장 검사 q06](../kits/full/sql/queries/q06_audit_integrity_verify.sql) | 0행이고, 검사한 행 수를 `NOTICE`로 알립니다. Superuser나 `trace_owner`로 실행합니다. |
| `SELECT * FROM trace.cross_plant_links;` | 0행입니다. 행이 있으면 원천과 대조해 고칩니다. |
| `SELECT * FROM trace.partition_health();` | `warning`이 비어 있습니다. |

**되돌리기:** 도중에 오류가 나면 전체가 취소되어 이전 상태로 남습니다. 원인을 고치고 다시 실행합니다. 끝난 뒤에는 이전 버전으로 내리는 스크립트가 없습니다. 1번의 DB 백업과 대기열을 함께 복구합니다. 백업 뒤에 들어온 기록은 사라지므로 확인이 끝날 때까지 앱과 수집기를 켜지 마세요.

| 바뀌는 것 | 기존 데이터 |
|---|---|
| `mes.shipment_lots` 추가 | 비어 있습니다. 시리얼 없이 나간 과거 로트 출하는 현장 기록으로 채워야 회수 대상에 나타납니다. 시리얼이 있는 제품은 `mes.shipment_units`에 적습니다. |
| 월별 파티션 24개월과 유지 함수 | 이번 달부터의 기본 파티션 행은 해당 월로 옮깁니다. 더 오래된 행이 있으면 `WARNING`으로 알립니다. 다른 시간대에서 만든 파티션은 경계를 유지하고 다음 파티션이 그 끝에서 이어집니다. |
| 공장이 다른 계보 연결 금지 | 기존 행은 **지우지 않고** `WARNING`으로 건수를 알립니다. `SELECT * FROM trace.cross_plant_links;`로 확인해 원천과 대조한 뒤 고치고, 안내된 `VALIDATE CONSTRAINT`를 실행합니다. 고치기 전에는 q01과 q02가 이런 연결을 `CROSS_PLANT_LINK`로 알립니다. |
| 감사 범위와 해시 규칙 | 기존 행의 해시는 그대로이고 `hash_version = 1`로 남습니다. 새 행은 2를 씁니다. 예전 `q06`은 규칙 1만 알기 때문에 함께 교체해야 합니다. 이전하기 전에 저장한 오류 선언은 원장에 없습니다. |
| 숫자가 아닌 수량(`NaN`) 금지 | `mes.material_lots`의 `received_qty`와 `remaining_qty`, `trace.unit_genealogy`의 `consumed_qty`에 `NaN`을 넣을 수 없습니다. 이미 있는 행은 **지우지 않고** `WARNING`으로 건수를 알립니다. 안내된 `SELECT`로 찾아 바른 수량을 넣고 `VALIDATE CONSTRAINT`를 실행합니다. 고치기 전에는 그 행의 다른 열도 바꿀 수 없고, q02가 `AMOUNT_NOT_A_NUMBER`로 알립니다. |
| 보류 번호 `hold_code` | 공장마다 따로 유일합니다. 이전에는 DB 전체에서 유일해야 했습니다. 쓰던 번호는 그대로입니다. 번호만으로 보류를 찾는 화면은 공장도 함께 지정하게 고치세요. |
| EPCIS 수집·조회 함수 | 저장된 사건은 그대로이고 함수만 새로 만듭니다. 업무 단계와 상태를 `cbv:`나 웹 주소로 적은 사건도 짧은 이름으로 찾습니다. 옮기지 않은 DB에서는 `capture`가 일부 문서를 `Unavailable`로 거절하고 이유를 알려 줍니다. |
| `partman_maintainer` | 이 역할은 `trace_owner`로 행동할 수 있습니다. `pg_partman` 없이 남아 있으면 `WARNING`과 회수 명령을 보여 줍니다. 같은 서버의 다른 DB가 쓸 수 있어 자동으로 회수하지 않습니다. |

q01, q02, q04, q08, q09와 Lite q01, q03은 열이나 행이 늘었고, q08은 결과가 둘이 됐습니다. 결과를 열 순서로 읽는 화면이 있다면 [회수 범위](#recall)의 설명과 대조하세요.

**옮긴 뒤 회수 질의의 `ALERT`가 늘 수 있습니다.** 로트째 출하하면서 `remaining_qty`를 줄이지 않는 공장에는 `MAY_HAVE_LEFT_WITH_ITS_LOT`이, 공정 손실을 기록하지 않는 공장에는 `LOT_USE_NOT_RECORDED`가 자주 나옵니다. 출하할 때 재고를 직접 줄이고, 이유는 [표](#recall-gaps)에서 확인하세요.

기존 공정의 필수 선행 공정 번호와 요청 당시 종료 시각은 무손실 복원이 어렵습니다. 이전한 공정의 키는 보존하고 해당 키의 재시도는 `IDEMPOTENCY_CONFLICT`로 돌려줍니다. 새 공정은 두 값까지 기록합니다. 앱 역할은 이미 수집된 공정과 측정 내용을 직접 수정할 수 없습니다. 기존 SQL에서 열 순서를 가정한 `SELECT *` 또는 전체 행 복사를 사용했다면 두 열이 추가된 점도 대조하세요.

<a id="recall"></a>

## 분할과 회수 범위

공급사 원료를 두 로트로 나눈 뒤 한쪽만 완제품에 넣었다면, 나누기 전 번호로도 출하품을 찾을 수 있어야 합니다. 질문마다 쓰는 조회문이 다릅니다.

| 현장에서 묻는 질문 | 실행 방법 |
|---|---|
| 같은 번호를 쓰는 공급사·품목은 무엇인가요? | [후보 목록 q09](../kits/full/sql/queries/q09_lot_candidates.sql)에서 로트 ID를 고릅니다. 모호한 번호로 보류를 실행하면 중단됩니다. |
| 과거에 장착했던 제품과 출하처는 어디인가요? | [정방향 q02](../kits/full/sql/queries/q02_forward_recall.sql)로 고객 후보와 분산 범위를 확인합니다. 예비품으로 나간 중간품과 시리얼 없는 로트를 받은 고객도 수량과 함께 나옵니다. `ALERT` 행이 있으면 고객 목록이 완전하지 않을 수 있습니다. [역방향 q01](../kits/full/sql/queries/q01_backward_genealogy.sql)로 부모 로트를 확인합니다. |
| 출하 당시와 현재 구성은 어떻게 다른가요? | [시점 비교 q08](../kits/full/sql/queries/q08_shipment_membership.sql)은 과거 노출, 출하 시점, 현재 상태를 나란히 반환합니다. [보류 q03](../kits/full/sql/queries/q03_contain_in_plant_holds.sql)은 현재 공장 안에 남은 대상에만 기록합니다. |
| 같은 측정 ID에 값이 다르면 어떻게 되나요? | [수집기](../kits/full/edge/edge_store_and_forward.py)가 신규·동일 재전송·충돌 수를 분리합니다. 원본은 보존하고 충돌은 SQLite에 격리합니다. |

Full의 `parent_lot_id`는 **물리적으로 분할된 원료의 상위 로트**로 해석합니다. 분류 코드나 창고 소속을 나타낸다면 이 전제를 먼저 정리하세요. 분할과 시리얼 배정에는 유효 시각 열이 없어 영구 관계로 봅니다. 여러 입력과 출력을 갖는 혼합에는 아래 변환 이벤트를 씁니다.

시리얼 없이 나간 제품과 중간품은 `mes.shipment_lots`에 기록합니다. 출하, 로트, 공장, 수량, 단위와 상자 번호(없으면 빈 문자열)를 넣습니다. 한 로트를 여러 고객에게 나눠 보내거나 한 출하에 여러 상자로 담을 수 있습니다. **재고인 `remaining_qty`는 자동으로 줄지 않으므로 출하한 만큼 직접 줄이세요.** 재고가 남아 있으면 로트 전체를 출하했어도 q02와 q03은 그 시리얼이 공장에 있을 수 있다고 봅니다. 부품으로 쓴 로트의 양은 `trace.unit_genealogy.consumed_qty`에 적습니다. 적지 않으면 1로 저장되므로 실제 쓴 양을 넣으세요.

```sql
-- 저장소 루트에서 시작한 psql 세션. 데모용 트랜잭션을 폐기합니다.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL ROLE mes_app_rw;
SET LOCAL app.plant_id = '10';
\set plant_id 10
\set supplier_lot_no 'SUP-LOT-99881'
\i kits/full/sql/queries/q09_lot_candidates.sql
\set supplier_code 'SUPA'
\set item_code 'RAW-SOLDER-01'
\i kits/full/sql/queries/q02_forward_recall.sql
\i kits/full/sql/queries/q08_shipment_membership.sql
\i kits/full/sql/queries/q03_contain_in_plant_holds.sql
\i kits/full/sql/queries/q03_contain_in_plant_holds.sql
ROLLBACK;
```

- 후보가 둘 이상이면 공급사와 품목 또는 `root_lot_id` 하나를 지정합니다. UUID만 입력할 때는 기존 psql 세션의 `supplier_lot_no`, `supplier_code`, `item_code`를 빈 문자열로 설정합니다. 범위가 모호하면 `21000`, 해당 로트가 보이지 않으면 `P0002`로 실패합니다.
- q02는 유효한 변환을 기준으로 과거에 한 번이라도 연결된 제품을 추적합니다. 두 번째 결과는 완제품뿐 아니라 **예비품으로 나간 중간품과 로트를 받은 고객**도 수량, 단위와 함께 보여 줍니다. `item_kind`는 완제품·중간품·원료와 시리얼·로트를 구분하고 `reached_by`는 원료가 어떻게 들어갔는지 알려 줍니다. 네 번째 결과는 종류별 한 줄과 `ALL` 한 줄로 물품, 출하된 물품, 출하 건, 고객과 확인된 배송지를 각각 중복 없이 셉니다.
- q02의 다섯 번째 결과는 이 회수가 **보지 못한 것**입니다. `ALERT`가 있으면 고객 목록이 완전하지 않을 수 있습니다. 이유별 뜻과 할 일은 [아래 표](#recall-gaps)에 있습니다. 행이 없다는 것은 표의 항목에서 빠진 기록을 찾지 못했다는 뜻이고, 입력하지 않은 출하가 없다는 증명은 아닙니다.
- 상태, 출하 시각, 출하 매핑 중 하나라도 출하를 가리키면 보류 대상에서 제외하고 공정 진행도 차단합니다. 출하 근거가 있지만 상태가 다른 수량은 `stale_status_cnt`로 확인합니다. q02는 통지 후보만 제공하며 외부 발송은 하지 않습니다.
- q08은 시리얼과 로트의 출하를 한 줄씩 보여 주며, 각 출하 헤더의 시각을 경로 전체에 적용합니다. 장착 시각은 포함하고 탈거 시각은 제외합니다. 출하 정각에 탈거된 부품의 과거 노출은 참이고 출하 당시 장착은 거짓입니다. 누락된 탈거 시각은 복원할 수 없습니다. 정정 전 지식 상태의 복원은 별도 문제입니다. q08의 두 번째 결과는 q02의 다섯 번째 결과 가운데 `ALERT` 행입니다. 행이 있으면 출하 목록이 완전하지 않을 수 있습니다.
- q01의 `as_of`에 오프셋을 포함한 시각을 넣으면 같은 규칙으로 역추적합니다. 입력 유형과 ID를 구별해 순환 경로를 닫습니다. 기본 결과는 부품·로트·변환마다 한 줄이고 가장 짧은 경로(`path`)와 경로 수(`path_count`)를 함께 줍니다. 경로마다 수량과 시각이 필요하면 `-v paths=all`을 씁니다. 경로 수가 `max_paths`(기본 10,000)를 넘으면 개수를 알리고 멈춥니다. 합류 경로의 수량을 단순 합산하지 마세요. 시리얼이 없는 제품은 `-v lot_id=로트UUID`로 시작합니다. 없는 시리얼은 빈 결과가 아니라 오류입니다. 다른 공장이 이 제품에 넣은 부품은 이름 없이 건수만 `ALERT`로 알립니다.
- q04는 장착 기록을 **한 줄만** 바꿉니다. 같은 위치에 부품이 둘 이상이면 `old_serial_no`, `old_lot_no`, `old_edge_id` 중 하나로 뺄 부품을 지정합니다. 지정하지 않으면 위치에 있는 부품을 나열하고 아무것도 바꾸지 않습니다. 이 공장(`app.plant_id`)의 그 위치에 장착된 부품이 없어도 아무것도 바꾸지 않고 `WARNING`이나 오류로 알립니다. 같은 로트의 부품이 두 줄이면 로트 번호로는 구별할 수 없으므로, 오류 메시지가 줄마다 `old_edge_id`, 수량과 장착 시각을 알려 줍니다. 위치마다 하나만 장착된다는 규칙은 스키마가 알 수 없어 제약으로 막지 않습니다.
- <a id="removed-qty"></a>로트의 수량이 1이 아닌 줄(볼트 4개, 접착제 0.35 G)은 q04에 **뺀 양을 `-v removed_qty=1`처럼** 적어야 합니다. 적지 않으면 로트, 수량과 단위를 알리고 아무것도 바꾸지 않습니다. 적으면 그 양만 탈거로 닫고, 나머지는 로트·위치·장착 시각이 같은 새 줄로 남겨 회수가 계속 찾습니다. 전부 뺐으면 줄의 수량을 그대로 적습니다. 0 이하, `NaN`, 줄의 수량보다 큰 값과 소수점 아래 다섯 자리부터는 거절합니다. 결과의 `removed_qty`, `rest_edge_id`, `rest_qty`는 뺀 양과 남은 줄입니다. 결과에 행이 없으면 아무것도 바뀌지 않은 것입니다. 같은 순간에 다른 사람이 그 줄을 바꾸면 오류 없이 이렇게 끝나므로, 위치를 확인하고 다시 실행합니다. q01의 기본 결과는 로트마다 한 줄이므로 남은 양을 보여 주고, 뺀 줄까지 보려면 `-v paths=all`을 씁니다.
- v0.17.x까지의 q04는 한 개만 뺐어도 줄 전체를 탈거로 닫았고, 한 위치에 부품이 여러 줄이면 모든 줄을 닫았습니다. 그러면 남은 부품을 회수해도 q03이 그 제품을 보류하지 않습니다. 그런 줄이 있었는지 [아래 질의](#old-rework)로 찾습니다.
- q09는 후보 로트에서 직접 나간 출하 건수, 수량과 고객도 보여 줍니다. q05와 q09는 목록만 보여 주므로, 앱 역할로 실행할 때 `app.plant_id`를 설정하지 않았거나 다른 공장으로 설정했으면 오류 없이 빈 결과가 나옵니다. 빈 결과를 '없음'으로 읽기 전에 이 설정을 확인하세요.
- q03은 현재 장착 상태와 출하 매핑을 확인하고 공장 내 최상위 대상에 원료별 활성 보류를 만듭니다. 출하품, 폐기품, 현재 다른 제품에 들어 있는 중간품은 제외합니다. 앱 역할로 실행할 때 `app.plant_id`를 설정하지 않았거나 다른 공장으로 설정했으면 빈 결과 대신 오류로 멈춥니다. 새 보류와 출하의 현장 동시 제어는 출하 확정 트랜잭션에서도 확인하세요. 데모는 첫 실행에서 한 건, 두 번째에 0건입니다.
- <a id="lite-ship"></a>Lite의 q01은 출하된 시리얼, 완제품 로트와 중간품을 출하 건마다 한 줄로 보여 줍니다. 고객은 `SHIP` 이벤트의 `attributes.customer`, 로트 수량과 단위는 `attributes.quantity`와 `attributes.uom`에서 읽습니다. 두 번째 결과는 없는 원료 로트, 고객이나 수량이 빠진 출하, 대상이 없는 `SHIP` 이벤트를 `ALERT`로 알립니다. 찾은 로트와 품목이 같은데 무엇으로 만들었는지 기록이 없는 시리얼은 `SERIAL_WITHOUT_LOT`으로 출하 번호와 고객까지 알려 줍니다. 폐기한 대상은 출하 칸이 빈 행으로 나오며, 두 번째 결과의 `SCRAPPED`로 구별합니다. 로트이면 폐기한 양도 함께 나오고, 양을 적지 않은 폐기는 `no amount recorded`로 적습니다. 완제품 로트의 역추적은 `q02`에 `-v object_type=LOT`을 지정합니다.
- Lite의 q01 기본 대상은 유효한 출하가 있거나 이후 사용 이력이 전혀 없는 시리얼과 로트입니다. 무효화된 조립만 있는 중간품을 자동으로 완제품으로 승격하지 않습니다. 실제 완제품 코드가 확정돼 있다면 `-v finished_part_no=품목코드`로 명시하세요. 이때 다른 품목으로 나간 출하는 `NOTICE`로 알립니다. q02는 단계마다 처음 도달한 대상만 다음 단계에 넘겨 가장 짧은 깊이를 표시합니다. 경로가 매우 많은 구조는 조회 제한 시간과 실행 계획을 검토하세요. 시간 초과는 조회 실패로 처리해야 합니다.

<a id="old-rework"></a>

### 예전 q04가 모두 뺀 것으로 적은 줄 찾기

v0.17.x까지의 q04로 부품을 교체했다면 관리자 계정으로 실행합니다. 여러 개가 든 줄과, 한 위치에서 같은 시각에 함께 닫힌 줄이 나옵니다. 작업 기록과 비교하고, 정말 모두 뺀 줄은 그대로 둡니다.

```sql
SELECT g.edge_id, u.serial_no, g.bom_position, coalesce(s.serial_no, l.lot_no) AS part, g.consumed_qty, l.uom,
       g.closed_together, m.still_mounted, g.unmounted_at, g.unmount_reason
FROM (SELECT e.*, count(*) OVER (PARTITION BY e.plant_id, e.parent_unit_id, e.bom_position, e.unmounted_at) AS closed_together
      FROM trace.unit_genealogy e WHERE e.link_status = 'UNMOUNTED_REWORK') g
JOIN mes.serialized_units u ON u.unit_id = g.parent_unit_id
LEFT JOIN mes.serialized_units s ON s.unit_id = g.child_unit_id
LEFT JOIN mes.material_lots l ON l.lot_id = g.child_lot_id
CROSS JOIN LATERAL (SELECT coalesce(sum(x.consumed_qty), 0) AS still_mounted FROM trace.unit_genealogy x
                    WHERE x.link_status = 'MOUNTED' AND x.parent_unit_id = g.parent_unit_id
                      AND x.bom_position = g.bom_position AND x.child_lot_id = g.child_lot_id) m
WHERE (g.child_lot_id IS NOT NULL AND g.consumed_qty <> 1) OR g.closed_together > 1
ORDER BY g.unmounted_at, u.serial_no, g.bom_position;
```

`closed_together`는 그때 함께 닫힌 줄의 수입니다. `still_mounted`는 같은 제품의 같은 위치에 지금 장착된 그 로트의 양입니다. 0이 아니면 이미 되살렸거나 새 q04로 나눈 줄일 수 있으므로, 두 번 고치지 않게 먼저 확인합니다.

**여러 개 가운데 일부만 뺀 줄**은 남은 양을 장착된 줄로 되살립니다. 다음은 네 개 가운데 한 개를 뺀 예입니다.

```sql
BEGIN;
INSERT INTO trace.unit_genealogy (plant_id, parent_unit_id, child_lot_id, bom_position, consumed_qty, mounted_exec_id, mounted_at)
SELECT plant_id, parent_unit_id, child_lot_id, bom_position, consumed_qty - 1, mounted_exec_id, mounted_at
FROM trace.unit_genealogy WHERE edge_id = '여기에-edge_id';
UPDATE trace.unit_genealogy SET consumed_qty = 1 WHERE edge_id = '여기에-edge_id';
COMMIT;
```

**함께 닫혔지만 빼지 않은 부품의 줄**은 다시 장착된 것으로 바꿉니다.

```sql
UPDATE trace.unit_genealogy SET link_status = 'MOUNTED', unmounted_at = NULL, unmount_reason = NULL
WHERE edge_id = '여기에-edge_id';
```

감사 원장에는 고친 줄의 이전 값과 새 값이 남습니다. 새로 넣은 줄은 최초 입력이라 [남지 않습니다](#audit). 고친 뒤 그 부품의 로트로 q02와 q03을 다시 실행합니다.

<a id="recall-gaps"></a>

### q02가 보지 못한 것

| 이유 | 뜻 | 할 일 |
|---|---|---|
| `SHIPPED_WITHOUT_SHIPMENT_LINE` | 시리얼이 출하된 것으로 표시됐지만 어느 출하에도 들어 있지 않아 고객을 모릅니다. | 출하 기록에서 고객을 찾아 `mes.shipment_units`에 넣습니다. |
| `SHIPPED_WITH_ITS_LOT` | 시리얼이 있는 제품의 로트 전체가 `mes.shipment_lots`에 수량으로 나갔고 재고(`remaining_qty`)가 0입니다. 그 시리얼도 출하된 것으로 세고, 출하 번호와 고객을 함께 알려 줍니다. 안내에 나온 로트가 모두 고객 목록에 있으면 참고 사항입니다. | 고객 목록에 없으면 알려 준 `root_lot_id`로 q02를 다시 실행합니다. |
| `MAY_HAVE_LEFT_WITH_ITS_LOT` | 로트나 그 로트를 나누기 전후의 로트가 수량으로 나갔는데, 이 시리얼이 그 안에 있었는지 알 수 없습니다. 로트 전체가 나갔어도 재고를 줄이지 않았으면 여기에 나옵니다. | 공장과 고객 양쪽에서 시리얼을 확인하고, 재고가 맞는지 봅니다. |
| `MAY_HAVE_LEFT_BEFORE` | 로트에서 나간 수량이 줄어든 재고보다 많습니다. 나갔다가 돌아온 제품이 있다는 뜻이고, 이 시리얼도 그 안에 있었을 수 있습니다. 그 로트가 고객 목록에 있으면 참고 사항입니다. | 고객 목록에 없으면 알려 준 `root_lot_id`로 q02를 다시 실행합니다. |
| `SERIAL_WITHOUT_LOT` | 이 회수가 찾은 로트와 품목이 같은 시리얼인데 로트도, 들어간 부품도, 변환 기록도 없습니다. 그 로트의 제품일 수 있지만 회수가 연결하지 못합니다. 조립이나 변환으로 들어간 제품까지 따라가서, 그대로 또는 다른 제품에 들어가 **공장을 떠난 시리얼**은 출하 번호와 고객을 함께 알려 줍니다. 이 고객은 고객 목록에 없을 수 있습니다. **출하 기록이 없는 시리얼**은 q03이 보류하지 않습니다. 그 시리얼이, 또는 그것이 들어간 제품이 모두 폐기됐으면 세지 않습니다. 시리얼에 로트도 부품도 적지 않는 공장에서는 자주 나옵니다. | 생산 기록에서 로트를 찾아 `mes.serialized_units.lot_id`에 넣고 q02를 다시 실행합니다. 찾지 못하면 알려 준 고객과 시리얼을 회수 범위에 넣을지 판단합니다. 전체 목록은 아래 질의로 봅니다. |
| `AMOUNT_NOT_A_NUMBER` | 로트의 입고량이나 재고, 또는 장착 수량이 `NaN`입니다. v0.18.0으로 옮기기 전에 들어온 값이며, 기록이 없는 사용과 출하를 찾는 비교를 할 수 없습니다. | 안내된 로트나 `edge_id`의 수량을 현장 기록에서 찾아 고치고 q02를 다시 실행합니다. |
| `LOT_USE_NOT_RECORDED` | 로트의 입고량에서 재고를 뺀 양이 장착·변환·출하로 기록된 양보다 많습니다. 기록이 없는 양을 함께 알려 줍니다. 공정 손실이나 재고 조사로 줄인 양도 기록이 없으면 여기에 나오므로, **손실을 기록하지 않는 공장에서는 이 경고가 자주 나옵니다.** 허용하는 차이는 소수점 반올림뿐입니다. | 빠진 사용이나 출하를 채웁니다. 손실이면 그 양이 맞는지 현장 기록과 대조합니다. |
| `LOT_USE_NOT_COMPARED` | 참고 사항입니다. 위의 비교를 하지 못한 로트입니다. 기록의 단위가 다르거나, 생산 수량이나 시리얼이 있는 제품 로트이거나, 반품이나 반영하지 않은 기록이 있어 나간 양이 줄어든 재고보다 많습니다. 단위는 환산하지 않고 `KG`와 `KGM`처럼 같은 단위의 다른 이름만 같게 봅니다. | 단위를 맞추거나, 반품과 재고를 현장 기록과 대조합니다. |
| `SCRAPPED_LOT` | 참고 사항입니다. 로트가 폐기 상태이므로 기록이 없는 양을 폐기한 것으로 봅니다. | 폐기한 양을 현장 기록과 대조합니다. |
| `CROSS_PLANT_LINK` | 다른 공장으로 이어진 연결이 있습니다. 이 회수는 그 공장을 찾지 않습니다. 다른 공장이 저장한 연결은 건수만 알려 줍니다. | 그 공장에서 회수를 따로 실행하고, [이전 안내](#schema-018)대로 연결을 고칩니다. |
| `SHIPMENT_WITHOUT_LINE` | 참고 사항입니다. 시리얼도 로트도 적지 않은 출하가 있습니다. | 무엇이 나갔는지 확인해 채웁니다. |
| `EPCIS_DEPARTURES_NOT_READ` | 참고 사항입니다. [EPCIS로만 받은 출하](#epcis-scope)가 있습니다. 건수는 1,000까지만 셉니다. | `epcis trace`로도 조회합니다. |

`SERIAL_WITHOUT_LOT`은 시리얼을 다섯 개까지만 보여 줍니다. 전체는 q02에 쓴 `root_lot_id`로 조회합니다. `left_plant`가 참이면 공장을 떠난 시리얼이고, `inside`는 그 시리얼이 들어간 제품입니다. 로트이면 `lot 로트번호`로 적습니다.

```sql
SELECT * FROM trace.serials_without_lot(10, ARRAY(
    SELECT node_id FROM trace.recall_items(10, '019b21c0-0002-7000-8000-000000000001') WHERE node_type = 'L'));
```

다음 두 경우는 묻지 않습니다. 부품을 **일부만** 적은 시리얼은 기록이 있는 것으로 봅니다. 회수가 시리얼에만 닿고 그 품목의 로트에는 닿지 않으면, 품목이 같은 다른 시리얼을 찾지 않습니다.

로트 전체가 수량으로 나가고 재고가 0이면 q03은 그 시리얼에 보류를 걸지 않습니다. 일부만 나갔거나 재고가 남아 있으면 공장에 있을 수 있으므로 보류 대상에 남깁니다. 한 번도 줄이지 않은 재고에서는 기록이 없는 사용을 찾을 수 없고, 이때는 알리지 않습니다.

<a id="audit"></a>

## 감사 원장에 남는 변경

아래 테이블의 변경은 이전 값과 새 값을 `audit.trace_events`에 남깁니다. 공장과 테이블마다 해시 체인이 하나씩 있습니다.

| 테이블 | 기록하는 변경 | 기록하지 않는 변경 |
|---|---|---|
| `trace.quality_holds` · `mes.shipments` · `mes.shipment_units` · `mes.shipment_lots` | 모든 열의 입력·수정·삭제 | 없음 |
| `trace.unit_genealogy` · `trace.operation_executions` · `trace.test_measurements` | 모든 열의 수정·삭제 | 최초 입력. 행 자체에 시각이 있고 건수가 많습니다. |
| `mes.material_lots` | `remaining_qty`를 제외한 모든 열의 수정과 삭제 | 최초 입력, 재고 증감 |
| `mes.serialized_units` | `last_op_seq`와 `updated_at`을 제외한 모든 열의 수정과 삭제 | 최초 입력, 공정 진행 번호 |
| `trace.epcis_events` · `trace.epcis_materials` | 모든 열의 수정·삭제. 오류 선언도 한 건씩 남습니다. | 사건의 최초 수집. 원문, 선언과 각각의 수집 시각은 `trace.epcis_history`에서 볼 수 있습니다. |

기준 정보(`master.*`), 작업 지시(`mes.work_orders`), 월별 파티션의 이동과 테이블 소유자의 `TRUNCATE`는 기록하지 않습니다. EPCIS 변환을 새로 수집하거나 정정하면 q02의 결과도 달라집니다. 누가 왜 바꿨는지 남기려면 트랜잭션에서 `app.user_id`와 `app.change_reason`을 설정합니다. 설정하지 않으면 `SYSTEM`과 `SYSTEM_OP`로 남고, DB 로그인 이름은 언제나 함께 기록합니다.

- **보호 범위:** 체인은 앱 역할의 변경과 저장된 행의 훼손을 찾습니다. Superuser, `trace_owner`와 이 역할로 행동할 수 있는 계정(`pg_partman` 구성의 `partman_maintainer`, Superuser 없이 설치한 로그인)은 트리거를 끄고 체인을 다시 만들 수 있습니다. 이런 변경까지 찾으려면 `audit.chain_heads`를 이 서버가 고칠 수 없는 저장소로 주기적으로 내보내고 대조하세요.
- **검사:** q06은 두 해시 규칙을 모두 검사하고 이상이 없으면 0행입니다. 앱 역할로 실행하면 일부만 보이므로 오류로 멈춥니다. 규칙 1은 필드를 `|`로 이어 붙여 값 안의 `|`와 구분하지 못했습니다. 규칙 2는 JSON 배열을 해시합니다.
- **비용:** PGlite 17.5에서 5,000행을 바꿨을 때 기록되는 변경은 행마다 약 0.25밀리초, 기록하지 않는 진행 번호 갱신은 약 0.01밀리초가 더 들었습니다. 감사 행은 색인을 포함해 약 7KB였습니다. 서버에서는 값이 다르므로 현장 자료로 다시 재세요.
- **동시성:** 같은 공장의 같은 테이블을 바꾸는 트랜잭션은 앞 트랜잭션이 끝날 때까지 기다립니다. 출하 확정처럼 여러 테이블을 바꾸는 작업은 짧게 끝내고 언제나 같은 순서로 바꾸세요. 순서가 다르면 교착 상태로 한쪽이 취소될 수 있습니다.

## 수집기 재전송과 확인

생산자가 최초에 생성한 전역 고유 `meas_id`, UTC 오프셋이 포함된 `measured_at`을 재전송 때도 사용합니다. PostgreSQL은 공장·종류·원천 키로 수신 기록을 찾습니다. 측정값과 `JSONB` 내용까지 일치하는지 확인합니다. 원천이 여럿이면 공정 키에 원천을 포함하고 128자 이내로 관리합니다.

| 결과 | 의미와 현장 처리 |
|---|---|
| `inserted` | 이번에 새로 저장하고 확인했습니다. |
| `replayed` | 기존 행에서 같은 키, 시각과 내용이 확인됐습니다. |
| `quarantined` | 값, 시각, 원본 확인에 문제가 있어 원문을 SQLite `measurement_conflicts`에 보존했습니다. 현장 담당자가 사유와 원천 기록을 대조합니다. |
| `rejected` | 서버의 열이 받을 수 없는 값이거나 서버가 거절한 행입니다. 원문과 이유를 SQLite `rejected`에 두고 나머지 행을 계속 보냅니다. 이전 버전의 수집기가 대기열에 남긴 행도 보내기 전에 같은 규칙으로 검사합니다. |
| 전송 오류 | 서버에 연결할 수 없거나 권한·테이블 문제로 모든 행이 실패하면 행이 대기열에 남습니다. 3초부터 60초까지 간격을 늘리며 다시 보냅니다. 서버 커밋 직후 중단된 경우 다음 전송이 기존 기록을 확인합니다. |

<a id="rejected"></a>`rejected`에 쌓인 행은 저절로 다시 보내지 않습니다. 수집기가 쓰는 파일을 `EDGE_SQLITE_PATH`로 지정하고 이유를 본 뒤, 원인을 고치고 다시 넣습니다.

```text
python kits/full/edge/edge_store_and_forward.py status
python kits/full/edge/edge_store_and_forward.py rejected
python kits/full/edge/edge_store_and_forward.py requeue --id 3
```

`status`는 기다리는 행, 거절된 행과 충돌 행의 수를 알려 줍니다. `oldestPending`은 기다리는 행 가운데 가장 이른 측정 시각(UTC)이며, 읽을 수 있는 시각이 없으면 `null`입니다. `requeue --all`은 모두 다시 넣습니다. 넣은 행이 여전히 규칙에 맞지 않으면 `stillRejected`로 세고 종료 코드 2로 끝납니다. 이때 `examples`에 행 번호와 이유를 다섯 건까지 적습니다. 모든 행의 이유는 `rejected` 명령으로 봅니다. 세 명령은 읽은 저장소의 전체 경로를 `store`에 적고, 저장소가 없으면 만들지 않고 종료 코드 3으로 끝납니다.

| 이유 | 뜻과 할 일 |
|---|---|
| `measured_at requires an explicit UTC offset` | 시각에 UTC 오프셋이 없습니다. 한국 시각인지 UTC인지 추측하지 않습니다. 원천을 확인해 오프셋을 붙이고 다시 넣습니다. |
| `measured_at is not a readable time` | 시각으로 읽을 수 없는 값입니다. `2026-12-01T08:00:00+09:00`처럼 고칩니다. |
| `measurements cannot be written as JSON` | 측정값에 NaN, 무한대나 `Decimal`처럼 JSON에 없는 값이 있습니다. 숫자, 글자나 `null` 가운데 맞는 것으로 고칩니다. |
| `measurements is not readable JSON` | 대기열에 있던 측정값이 깨져 읽을 수 없습니다. 원천에서 다시 보냅니다. |
| `measurements holds two different values for …` | 측정값에 같은 이름이 서로 다른 값으로 두 번 있습니다. v0.1.0은 파이썬의 키 `1`과 `"1"`을 이렇게 저장했습니다. 그대로 보내면 서버에는 뒤의 값만 남습니다. 원문을 보고 이름을 나눕니다. |
| `measurements holds the number …` | `1e400`처럼 배정밀도 실수로 나타낼 수 없는 큰 수입니다. 원천에서 값과 단위를 확인합니다. |
| `… instead of text` · `… not UTF-8 text` | 글자가 들어갈 열에 바이트나 목록이 있습니다. 원천에서 글자로 바꿔 다시 보냅니다. |
| `a value of the row cannot be read` | 프로그램이 넘긴 객체를 글자로 바꾸다가 오류가 났습니다. 그 값은 남지 않으므로 원천에서 다시 보냅니다. |
| `… is not a UUID` · `… is required` | ID가 UUID가 아니거나 값이 비어 있습니다. 원천 기록에서 찾아 채웁니다. |

이전 수집기가 바꿔 저장한 값은 새 수집기가 알아낼 수 없어 그대로 보냅니다. v0.17.0까지는 비어 있는 `test_step_code`와 `spec_version`을 글자 `None`으로 저장했습니다. v0.1.0은 `overall_pass`에 글자가 오면 `"NG"`도 합격으로 저장했습니다. 원천이 그런 값을 보냈다면 서버의 측정값과 대조하세요.

값을 고칠 때는 수집기를 멈추고 저장소를 복사해 둔 뒤 `rejected` 테이블의 `attempted`를 바꿉니다. 다음은 시각에 오프셋을 붙이는 예입니다. 한 번만 실행하고, 이어서 `requeue --all`로 다시 넣습니다.

```python
import json, sqlite3

db = sqlite3.connect("edge_buffer/trace_buffer.db")  # EDGE_SQLITE_PATH로 지정한 파일
found = db.execute("SELECT rejected_id, attempted FROM rejected WHERE reason LIKE '%UTC offset%'").fetchall()
for number, text in found:
    row = json.loads(text)
    row["measured_at"] += "+09:00"  # 측정한 곳의 오프셋
    db.execute("UPDATE rejected SET attempted = ? WHERE rejected_id = ?", (json.dumps(row), number))
db.commit()
```

JSON으로 옮길 수 없는 행은 `attempted`의 `unreadable` 아래에 받은 값을 글자로 남깁니다. 잘못 읽은 값을 보내지 않도록 `requeue`는 이런 행을 넣지 않고 이유를 알립니다. 값을 확인해 `unreadable` 없이 다시 저장하거나 원천에서 다시 보내세요.

**접속 주소:** 다른 컴퓨터의 서버에 접속할 때는 `EDGE_PG_DSN`에 `sslmode=verify-full` 또는 `verify-ca`가 있어야 합니다. 없으면 수집기가 시작하지 않습니다. 암호화하지 않는 내부망을 그대로 써야 하면 `--allow-plaintext`나 `EDGE_PG_ALLOW_PLAINTEXT=1`로 허용하며, 시작할 때마다 경고합니다. 기존 수집기를 v0.18.0으로 바꾸기 전에 이 값을 먼저 확인하세요. 비밀번호에 `/`나 `@`가 있으면 `%2F`, `%40`으로 적습니다.

`flush_batch_report`가 `inserted`, `replayed`, `quarantined`, `rejected` 네 수치를 돌려줍니다. v0.17.x까지는 세 개였으므로 값을 순서대로 받는 코드는 고쳐야 합니다. 기존 `flush_batch_to_postgres`는 확인된 신규·재전송 수를 반환하며, 격리가 있으면 `MeasurementConflict`를, 거절이 있으면 `MeasurementRejected`를 발생시킵니다. `enqueue_local`도 이미 대기 중인 ID와 내용이 다르면 충돌 원문을, 서버가 받을 수 없는 값이면 거절 원문을 저장하고 각각 같은 예외를 발생시킵니다. 동일한 로컬 대기열에는 전역 고유한 UUID를 사용하세요. 기존 원본, 격리 행과 백업은 접근을 제한하고 보존 기한을 정하세요.

공정 함수는 같은 요청에 `DUPLICATE_IGNORED`와 최초 실행 ID를, 같은 키의 다른 내용에는 `IDEMPOTENCY_CONFLICT`와 기존 실행 ID를 반환합니다. 충돌 시 새 키로 자동 재시도하지 마세요. 장기 보관으로 원본이 분리된 측정은 `ORIGINAL_UNAVAILABLE`로 격리합니다. `capacity`는 수신 기록이 장기 누적되는 비용을 포함합니다. 감사·EPCIS·로컬 격리 용량은 현장 자료로 별도 산정합니다.

## GS1과 설비 교정

- 지원 필드는 AI 01·10·11·17·21입니다. 체크 숫자, 길이, CSET 82, 중복과 실제 날짜를 검사합니다. 가변 길이 필드 다음에 다른 필드가 오면 그룹 구분자 ASCII 29를 포함해야 합니다. 단독 로트 스캔을 허용하므로 거래 품목 전체의 GS1 조합 규칙은 별도로 검증합니다.
- 재실행에는 `mes.parse_gs1_barcode(scan, reference_date)`로 기준일을 지정합니다. 한 인수 호출은 현재 날짜를 사용합니다. `DD=00`은 기존 말일 변환 규칙을 유지합니다.
- 작업의 처음부터 끝까지 하나의 교정 기록이 덮어야 합니다. 맞닿은 두 기록의 합집합만 작업 전체를 덮으면 거부합니다. 1밀리초 미만인 작업도 실제 종료 시각을 유지합니다. 시작과 종료가 같으면 닫힌 한 시점으로 봅니다. 공장과 설비를 함께 확인하며 기간 축소나 삭제도 검사합니다. [PostgreSQL 18 기간 외래 키](https://www.postgresql.org/docs/18/sql-createtable.html)로 옮길 때 이 정책 차이를 검토하세요.

<a id="epcis-scope"></a>

## EPCIS 사건에서 저장만 하는 것

SQL은 받은 EPCIS 사건을 모두 저장하지만 입고나 출하로 **바꾸지 않습니다**. `shipping`, `departing`, `consigning`으로 나간 물품과 `receiving`, `arriving`, `accepting`으로 들어온 물품은 `mes.shipments`와 로트 재고에 반영되지 않습니다. q02는 나간 사건이 있으면 `EPCIS_DEPARTURES_NOT_READ`로 알리며, 들어온 사건은 어떤 SQL 질의도 해석하지 않습니다. 이 흐름은 `epcis trace`로 따로 조회하세요. 자재에 매핑한 변환만 아래 방법으로 MES 계보에 연결됩니다.

## 매핑 전용 어댑터로 EPCIS 2.0 변환 이벤트 가져오기와 내보내기

Full은 [예시](../kits/full/examples/epcis/transformation.json), [정정](../kits/full/examples/epcis/correction.json), [현장 매핑](../kits/full/examples/epcis/bindings.json)을 제공합니다. 매핑에는 외부 클래스 URI별 로트 UUID와 인스턴스 URI별 시리얼 UUID를 명시합니다. 아래는 데모 DB에서 이벤트를 입력한 뒤 롤백하는 Python 예시입니다.

```python
from pathlib import Path
import psycopg

examples = Path("kits/full/examples/epcis")
bindings = (examples / "bindings.json").read_text("utf8")
with psycopg.connect(dbname="pgtrace_demo", host="127.0.0.1") as db:
    with db.transaction(force_rollback=True):
        db.execute("SET LOCAL ROLE mes_app_rw")
        db.execute("SET LOCAL app.plant_id = '10'")
        for filename in ("transformation.json", "correction.json"):
            document = (examples / filename).read_text("utf8")
            counts = db.execute(
                "SELECT * FROM trace.capture_transformations(10,%s::jsonb,%s::jsonb)",
                (document, bindings),
            ).fetchone()
            print(counts)
        exported = db.execute("SELECT trace.export_transformations(10)").fetchone()[0]
        print(len(exported["epcisBody"]["eventList"]))
```

예상 결과는 입력·재전송·정정 순으로 `(1, 0, 0)`, `(1, 0, 1)`이고 내보낸 이벤트는 2개입니다. 원문은 유지하고 정정 선언이 붙은 변환은 유효 계보에서 제외합니다. `SUP-LOT-99881`의 대상 완제품은 첫 입력 후 3개, 정정 후 2개입니다.

- 표준 컨텍스트의 EPCISDocument 2.0 중 양쪽 입력과 출력이 모두 있는 TransformationEvent만 지원합니다. 이벤트 ID와 명시한 시간대, 양수인 수량이 필요합니다. 단위가 없는 개수는 EA로 다룹니다. 단위 변환과 원료별 투입 비율의 추정은 하지 않습니다.
- 한 번에 이벤트 1,000개까지 가져옵니다. 같은 transformationID를 여러 활성 이벤트로 나누는 표현, 원격 컨텍스트 해석, 다른 이벤트 유형과 저장소 REST API는 지원 범위 밖입니다. 내보내기는 공장별 이벤트 전체를 새 문서에 담으므로 대량 교환 시 수신 측 제한에 맞게 나누세요.
- 오류 선언이 참조하는 정정은 같은 공장에 있거나 같은 입력에 포함돼야 합니다. 누락·자기 참조·순환 참조, 기존 ID의 내용 변경과 기존 매핑 변경을 거부합니다. 이벤트 시각은 마이크로초까지 사용합니다.
- 외부 문서는 신뢰된 상위 시스템에서 [GS1 공식 스키마](https://github.com/gs1/EPCIS/blob/6f71468231838e424bb5dfa836e006e8dc69615c/EPCIS-JSON-Schema.json)와 현장별 필수 속성으로 검증하고, 요청 크기와 공장 접근 권한을 제한하세요. 수집 함수는 지원하는 하위 집합의 업무 조건을 확인합니다. 세션의 `app.plant_id` 값은 신뢰된 서비스가 인증한 공장에 한해 설정해야 합니다. 이 값만으로 호출자를 인증할 수는 없습니다.
