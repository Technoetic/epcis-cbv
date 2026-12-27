# Full 키트 안내 (PostgreSQL 17)

여러 공장의 제조 이력 데이터베이스를 만드는 SQL, 운영 설정, 수집기입니다. 이 폴더에서 명령을 실행합니다.

## 무엇이 들어 있나

| 경로 | 내용 |
|---|---|
| `install.sql` | 빈 데이터베이스에 전체 구조를 만드는 설치 파일 |
| `sql/` | 역할, 테이블, 파티션, 함수, 감사 원장, 공장별 접근 제한. 번호 순서로 실행됩니다 |
| `sql/queries/` | 역추적(q01), 리콜 범위(q02), 보류(q03), 부품 교체(q04), 감사 점검(q06) 등 조회 예제 |
| `sql/07_demo_seed.sql` | 합성 시험 데이터. 운영 데이터베이스에는 넣지 않습니다 |
| `migrations/` | 예전 버전에서 올리는 스크립트 |
| `ops/` | PostgreSQL, Patroni, PgBouncer, HAProxy, Keepalived, pgBackRest, 모니터링 설정 예제 |
| `edge/` | 현장 수집기(Python). 끊겨도 SQLite에 모았다가 보냅니다 |
| `epcis/`, `examples/` | EPCIS 이벤트 도구와 합성 예제 |

## 설치 순서

먼저 시험용 PostgreSQL 17에서 해 봅니다. 확장 `btree_gist`와 `pgcrypto`가 필요합니다. 모니터링에 쓰는 `pg_stat_statements`와 `pgstattuple`은 만들 수 없으면 `WARNING`으로 알리고 넘어갑니다.

```sh
createdb mes_traceability
psql -X -v ON_ERROR_STOP=1 -d mes_traceability -f install.sql
```

`install.sql`은 관리자 계정으로 한 번만 실행합니다. 관리자 계정이 없는 관리형 서버에서는 `CREATEROLE` 권한이 있는 데이터베이스 소유자로 실행하고, `WARNING` 줄이 알려 주는 일을 마칩니다. 중간에 실패하면 전부 취소됩니다.

시험 데이터가 필요하면 빈 시험 데이터베이스에서만 다음을 실행합니다.

```sh
psql -X -v ON_ERROR_STOP=1 -d mes_traceability -f sql/07_demo_seed.sql
```

월별 파티션은 설치한 달의 두 달 전부터 24개월 뒤까지 만듭니다. 저절로 늘지 않으므로 `ops/partition_maintenance.sql`을 날마다 실행하도록 등록합니다. 예제는 `ops/partition-maintenance.timer`에 있습니다. `pg_partman`을 쓰려면 `sql/02_partitions_partman.sql`을 네이티브 파일 대신 사용합니다. 둘을 함께 쓰지 않습니다.

## 바꿀 값

| 찾을 글자 | 파일 | 바꿀 값 |
|---|---|---|
| `REPLACE_WITH_` | `ops/patroni.yml`, `ops/pgbackrest-repo.conf` | 비밀번호와 저장소 키. 비밀 관리 도구로 넣고 저장소에 커밋하지 않습니다 |
| `auth_pass` | `ops/keepalived.conf` | 8자 이내의 새 값. `#`과 `!`는 쓰지 않습니다 |
| `10.10.20.` | `ops/` 전체 | 현장 서버 주소 |
| `mes_traceability` | `ops/` 전체 | 데이터베이스 이름을 바꿨다면 그 이름 |

역할(`mes_app_rw`, `edge_ingest_rw`, `qa_recall_ro` 등)은 비밀번호 없이 만들어집니다. `psql`에서 `\password mes_app_rw`처럼 정합니다. 수집기의 접속 정보는 환경 변수 `EDGE_PG_DSN`으로 줍니다. 다른 컴퓨터의 서버라면 `sslmode=verify-full`이나 `sslmode=verify-ca`를 넣어야 합니다. 없으면 수집기가 시작하지 않습니다.

남은 자리 표시를 찾습니다. Windows PowerShell에서는 `Select-String -Path ops\* -Pattern REPLACE_WITH_`를 씁니다.

```sh
grep -rn "REPLACE_WITH_" ops
```

## 확인하기

EPCIS & CBV 플러그인 폴더에서 정적 점검을 실행합니다. `<이 폴더>`는 이 안내가 있는 폴더입니다.

```sh
node scripts/epcis.cjs check --project "<이 폴더>" --profile full --fail-on-finding
```

종료 코드는 0이 통과, 2가 지적 있음, 3이 다 확인하지 못함입니다. 이 점검은 파일만 읽습니다. 설치된 데이터베이스의 감사 원장은 다음 조회로 확인합니다. 설치한 관리자 계정이나 `trace_owner`로 실행합니다. 두 결과 모두 0행이어야 하고, 검사한 행 수가 `NOTICE`로 나옵니다.

```sh
psql -X -d mes_traceability -f sql/queries/q06_audit_integrity_verify.sql
```

회수 조회 `q02_forward_recall.sql`은 결과가 다섯 개입니다. **마지막 결과를 먼저 보세요.** `ALERT` 행이 있으면 고객 목록이 완전하지 않을 수 있습니다.

부품 교체 `q04_rework_replace.sql`은 한 줄에 여러 개가 든 로트(볼트 4개 등)에서는 뺀 양을 `-v removed_qty=1`처럼 적어야 실행됩니다. 나머지는 장착된 채로 남습니다.

## 새 버전으로 올리기

1. 새 버전을 같은 프로젝트의 다른 폴더에 만듭니다(`--out traceability-new`). `--force`는 고친 설정까지 덮어씁니다.
2. 두 폴더를 비교해 현장에서 바꾼 값을 옮깁니다. 처음 받은 파일의 SHA-256은 프로젝트 폴더의 `.pg-traceability/manifest-<만든 시각>.json`에 있습니다. 지금 파일의 SHA-256이 그 값과 다르면 현장에서 고친 파일입니다. `manifest.json`은 방금 만든 폴더의 목록입니다.
3. 데이터베이스는 파일을 바꿔도 그대로입니다. 아래 표에서 처음 설치한 버전에 맞는 스크립트 하나를 고릅니다. 백업에서 복구한 사본에 먼저 실행한 뒤 운영 데이터베이스에 실행합니다.
4. 스크립트가 끝난 뒤 `sql/queries/`와 `edge/`의 파일을 새 것으로 바꿉니다. 새 조회 파일은 옮기지 않은 데이터베이스에서 오류로 멈춥니다.
5. cron이나 모니터링에 복사해 둔 예전 `q06`도 **스크립트와 함께** 바꿉니다. 예전 `q06`은 옮긴 뒤에 쓰인 감사 행을 모두 훼손된 행으로 잘못 알립니다.

| 처음 설치한 버전 | 스크립트 |
|---|---|
| 0.1.0 | `migrations/from_0_1_0.sql` |
| 0.2.0 | `migrations/from_0_2_0.sql` |
| 0.3.0부터 0.16.x까지 | `migrations/from_0_3_0.sql` |

Superuser로 실행하세요. v0.2.0부터는 `BYPASSRLS`가 있고 `trace_owner`와 `trace_ri_guard`의 구성원인 역할로도 됩니다. 권한이 모자라면 스크립트가 시작할 때 멈추고 필요한 `GRANT`를 알려 줍니다.

옮긴 뒤에는 회수 질의의 `ALERT`가 늘 수 있습니다. 로트째 출하하면 `mes.material_lots.remaining_qty`를 직접 줄여야 하고, 공정 손실을 기록하지 않으면 `LOT_USE_NOT_RECORDED`가, 시리얼에 로트도 부품도 적지 않으면 `SERIAL_WITHOUT_LOT`이 자주 나옵니다. 수량에 `NaN`이 든 행이 있으면 스크립트가 `WARNING`으로 알리고 행은 그대로 둡니다.

버전을 확인하는 질의, 잠금 시간, 확인과 되돌리는 방법은 EPCIS & CBV 플러그인 폴더의 `docs/upgrade-0.2.md`에 있습니다.
