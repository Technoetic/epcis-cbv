# 24개 PostgreSQL 17 제조 부품 추적성 통제 항목 (`T01`–`T24`)

`scripts/epcis.cjs check`는 제조 이력 데이터베이스의 SQL, 설정 파일, 수집기 코드를 읽고 **6개 분류 24개 항목**을 점검합니다. 파일만 읽습니다. 데이터베이스에 접속하지 않고, SQL을 실행하지도 않습니다.

이 점검은 **이 저장소의 Full·Lite 키트를 위해 만들었습니다**. 다른 프로젝트에도 쓸 수 있지만, 그때는 일부 항목만 판정합니다. 판정하지 못한 항목은 통과로 세지 않고 `not_checked`로 표시합니다.

---

## 결과 읽는 법

항목마다 네 가지 가운데 하나가 나옵니다.

| `status` | 뜻 |
| :--- | :--- |
| `pass` | 찾는 것을 읽었고, 잘못된 점이 없습니다. `evidence`에 무엇을 읽었는지 적습니다. |
| `fail` | 고칠 곳이 있습니다. `findings`에 파일과 줄이 있습니다. |
| `not_applicable` | 이 항목이 다루는 것이 프로젝트에 없습니다. |
| `not_checked` | 다루는 것이 있거나 있을 수 있지만 읽지 못했습니다. `reason`에 까닭이 있습니다. |

전체 결과는 `verdict`입니다.

| `verdict` | 언제 | 종료 코드 | `--fail-on-finding`을 주면 |
| :--- | :--- | :---: | :---: |
| `pass` | 읽을 것을 다 읽었고 지적이 없습니다. | 0 | 0 |
| `fail` | 지적이 하나 이상 있고, 나머지는 다 확인했습니다. | 0 | 2 |
| `fail` | 지적이 하나 이상 있고, 다 확인하지도 못했습니다(`incompleteReasons`가 비어 있지 않음). | 3 | 2 |
| `incomplete` | 지적은 없지만 다 확인하지 못했습니다. | 3 | 3 |

다 확인하지 못했으면 지적이 있든 없든 3입니다. `--fail-on-finding`을 주면 지적이 먼저이므로 2입니다. **CI에서는 `--fail-on-finding`을 붙이고 0이 아니면 실패로 처리하세요.** 이 옵션이 없으면 다 읽은 프로젝트에 지적이 있어도 0입니다.

다음 가운데 하나라도 해당하면 다 확인하지 못한 것입니다. 지적이 없으면 `verdict`가 `incomplete`입니다. 까닭은 `incompleteReasons`에 모두 적습니다.

- 읽은 파일이 하나도 없습니다.
- 읽지 못한 파일이 있습니다(인코딩, 크기, 개수, 압축한 덤프, 템플릿).
- Full이나 Lite 키트의 테이블을 찾지 못했습니다. `--profile full`이나 `--profile lite`를 주었는데 그 키트의 테이블이 없을 때도 같습니다. SQL 파일이 하나도 없어도 마찬가지입니다.
- `blocking` 항목 가운데 `not_checked`가 있거나, 관련 있는 항목의 절반도 판정하지 못했습니다.
- 끝까지 읽을 수 없는 SQL이 있거나, 설치 스크립트가 부르는 파일이 없습니다.
- 테이블을 프로그램 코드로 만듭니다. Django 모델, Alembic, SQLAlchemy의 모델과 `create_all`, Rails의 `create_table`, Laravel의 `Schema::create`, GORM의 `AutoMigrate`, TypeORM·MikroORM·JPA의 `@Entity`, Drizzle의 `pgTable`, Sequelize의 `sequelize.sync`, Peewee의 `create_tables`, Tortoise의 `generate_schemas`, EF Core의 `EnsureCreated`, Exposed의 `SchemaUtils.create`를 알아봅니다. SQLAlchemy, Rails, Laravel, TypeORM·MikroORM·JPA, Drizzle이면, 읽은 SQL에 같은 이름의 테이블이나 뷰가 있을 때는 묻지 않습니다. SQLite만 쓰는 코드도 묻지 않습니다.

`--profile`에는 `auto`(기본값), `full`, `lite`만 쓸 수 있습니다. 다른 값은 오류이고 종료 코드는 1입니다.

### 읽는 파일과 한도

SQL, `postgresql.conf`, `pg_hba.conf`, `patroni.yml`, PgBouncer·pgBackRest·Keepalived·systemd·Docker·Prometheus 설정, 셸, Python, JavaScript/TypeScript를 읽습니다. Java, C#, Go 등은 비밀번호, 세션 락, 보호 장치를 바꾸는 SQL만 찾습니다. 파일 하나는 4 MiB, 모두 합쳐 64 MiB와 10,000개까지입니다.

UTF-8과 바이트 순서 표시가 있는 UTF-16을 읽습니다. CP949 파일은 읽지 못한 파일로 세고 바꾸는 명령을 알려 줍니다. `.env`, 숨김 폴더, `node_modules`, `dist`, `build` 등은 일부러 열지 않고 `notOpened`에 적습니다.

### 숨은 문자

읽은 파일에 눈에 보이지 않는 문자가 있으면 `unicodeFindings`에 적고 `verdict`는 `fail`입니다. 통제 항목 번호는 없습니다. 화면에 보이는 글과 실제로 실행되는 글이 달라질 수 있기 때문입니다.

| 문자 | 언제 지적하나 |
| :--- | :--- |
| 글의 방향을 바꾸는 문자(`U+202A`–`U+202E`, `U+2066`–`U+2069`) | 어디에 있든 지적합니다. |
| 폭이 없는 이음 문자(`U+200C`, `U+200D`) | 이모지 사이, 그리고 아랍·페르시아·인도계 등의 글자 옆에서는 지적하지 않습니다. |
| 폭이 없는 공백(`U+200B`) | 태국·라오스·크메르·미얀마·티베트 글자 옆에서는 지적하지 않습니다. 한글 옆에서는 지적합니다. |
| 방향 표시(`U+200E`, `U+200F`, `U+061C`) | 같은 줄에 아랍·히브리 글자 등이 있으면 지적하지 않습니다. |
| 파일 맨 앞이 아닌 바이트 순서 표시(`U+FEFF`) | 지적합니다. |

영문자, 숫자, 밑줄 사이에 끼어 있으면 같은 줄에 무엇이 있든 지적합니다. 결과에 적힌 줄과 열에서 그 문자를 지우면 됩니다. 이 밖의 보이지 않는 문자와 모양이 비슷한 다른 글자는 찾지 않습니다.

### SQL을 읽는 방법

SQL은 줄이 아니라 문장 단위로 읽습니다. 주석과 문자열 안의 글자는 증거로 쓰지 않습니다. 파일은 실행되는 순서로 봅니다. 설치 스크립트의 `\i`·`\ir`, 파일 이름의 번호, 경로 순서를 차례로 따릅니다. **나중 문장이 이깁니다.** 보호 장치를 만든 뒤 `DISABLE ROW LEVEL SECURITY`, `DROP TRIGGER`, `GRANT ... TO PUBLIC` 등으로 풀면 지적합니다. 다만 트리거는 원장의 수정과 삭제를 막는 것만 봅니다. Full 키트의 트리거 20개 가운데 2개(`trg_block_audit_ud`, `trg_block_audit_trunc`)이고, 원장에 기록을 남기는 트리거 등 나머지 18개는 지우거나 꺼도 지적하지 않습니다. `GRANT ... TO PUBLIC`은 `SECURITY DEFINER` 함수의 실행 권한과 행 수준 보안이 없는 파티션의 권한만 지적합니다. 보호된 테이블을 읽는 뷰를 다시 열면 `not_checked`입니다. 키트의 `migrations/from_*.sql`처럼 이름에 번호가 없고 설치 파일을 직접, 또는 함께 쓰는 다른 파일을 거쳐 다시 읽는 업그레이드 스크립트는 사용자가 더한 마이그레이션보다 먼저 봅니다. 설치 스크립트가 있으면, `migrations`·`upgrades`·`versions` 폴더에서 이름이 `from_0_1_0.sql`처럼 `from_`과 버전으로 시작하는 파일은 다른 파일을 읽지 않아도 업그레이드 스크립트로 봅니다. 새로 설치할 때는 이런 스크립트를 실행하지 않습니다. 그래서 **업그레이드 스크립트를 뺀 상태, 곧 새로 설치한 상태도 따로 판정합니다.** 새로 설치한 곳에만 있는 문제에는 `in a new installation, which does not run ...`라고 적습니다. 순서를 알 수 없는 두 파일이 서로 어긋나면 `not_checked`입니다. 파일 이름은 다음과 같이 봅니다.

- **되돌리는 파일**: `x.down.sql`, `0007_down.sql`, `x_up.sql`과 짝을 이루는 `x_down.sql`, `rollback_12.sql`, `13_revert.sql`, Flyway의 `U12__`, `down`·`rollback` 폴더의 파일입니다. 적용하지 않습니다(`notApplied`).
- **Flyway의 `V`와 `R` 파일**: 이름에 어떤 낱말이 있어도 적용합니다.
- **이름 가운데의 `down`**: 보통 낱말로 봅니다. `machine_down_events.sql`은 적용합니다.
- **이름만으로 알 수 없는 파일**: `cleanup`, `reset`, `drop_all` 등이 든 파일입니다. 다른 파일과 이어지는 번호가 있으면 적용합니다. 번호가 없거나, 다른 파일이 만든 테이블이나 스키마를 지우면 적용하지 않습니다. 적용하지 않은 파일이 보호 장치만 풀면 해당 항목을 `not_checked`로 표시합니다.

실행 중에 만들어지는 SQL도 따라갑니다. 같은 본문에서 값을 넣은 변수, `format()`, `string_agg`, 배열과 반복문, psql의 `\set` 변수와 `\gexec`, 스크립트가 부르는 함수와 프로시저의 본문이 대상입니다. **찾아냈지만 따라가지 못한 SQL은 통과시키지 않습니다.** 행 수준 보안, 정책, 트리거, `PUBLIC` 권한, `search_path`, 파티션을 바꿀 수 있으면 해당 항목을 `not_checked`로 표시하고 파일과 줄을 적습니다. 찾아내지 못하는 모양은 아래 공통된 한계에 있습니다. `not_checked`가 되는 것은 다음과 같습니다.

- 테이블이나 파일 밖에서 가져온 문장을 실행하는 `EXECUTE`와 `\gexec`
- `IF`, `CASE`, 예외 처리 안에 있어 실행 여부를 알 수 없는 문장
- 모든 함수에서 `PUBLIC` 권한을 거두는 반복문처럼, 옳은 일을 하지만 대상이 파일에 없는 문장
- 프로그램 코드(Python, JavaScript/TypeScript, Java, C#, Go 등), 셸, Compose 파일 안의 SQL. 주석, 시험 코드, 마이그레이션의 되돌리는 쪽(`downgrade()`, `down()`, `reverse_sql`, 목록의 `down` 항목)은 보지 않습니다.
- 프로그램 코드에서 `ENABLE`·`DISABLE` 자리에 변수를 넣은 문장. `("ENABLE", "FORCE")`처럼 켜는 말만 차례로 넣는 반복문은 켜는 문장으로 봅니다.
- 프로그램 코드에서 원장 트리거의 함수를 지우거나 바꾸는 문장, 원장 테이블이나 그 스키마를 지우는 문장, `session_replication_role`을 바꾸는 문장과 접속 옵션(`-c session_replication_role=replica`)
- 보호된 테이블을 복사하는 구체화된 뷰(`MATERIALIZED VIEW`), 이름을 실행 중에 만드는 `CREATE TABLE ... AS`
- `security_invoker` 없이 보호된 테이블을 읽는 뷰([`T16`의 뷰](#t16-views))
- 모든 공장 테이블의 행 수준 보안을 켜는 반복문과 테이블을 만드는 파일 가운데 무엇이 먼저 실행되는지 알 수 없는 테이블([`T16`의 반복문](#t16-loop))

모든 항목에 공통된 한계가 있습니다.

- 시험·예제 폴더(`test`, `tests`, `__tests__`, `__mocks__`, `fixtures`, `examples`, `.github`)의 프로그램 코드와 SQL은 판정하지 않습니다. 다른 SQL이 `\i`나 `\ir`로 부르는 SQL은 어느 폴더에 있든 판정합니다. 그 밖의 폴더에서는 시험 도구가 쓰는 이름만 뺍니다: `conftest.py`, `*.test.js`, `*.spec.ts`, `*_test.go`, `*_spec.rb`. 다음 두 가지는 이름과 내용을 함께 봅니다. `test_*.py`와 `*_test.py`는 `pytest`나 `unittest`를 쓰거나 시험 함수가 있을 때, `t` 폴더의 `*.sql`과 `*.pg`는 pgTAP의 `plan()`, `no_plan()`, `finish()`를 부를 때만 뺍니다. 그래서 누설 시험기의 수집기 `leak_test.py`나 `t` 폴더에 둔 설치 SQL은 판정합니다. `AUTOINCREMENT`나 `PRAGMA`를 쓰는 SQLite용 SQL도 판정하지 않습니다. 판정하지 않은 파일은 `notJudged`에 모두 적습니다.
- `\if` 조건은 따지지 않고 두 갈래를 모두 읽습니다. `BEGIN ... ROLLBACK`으로 취소한 문장도 실행한 것으로 봅니다.
- 만들기만 하고 스크립트에서 부르지 않는 함수의 본문은 판정하지 않습니다. 나중에 사람이 부르면 보호 장치가 풀릴 수 있습니다.
- 문서와 Terraform 등 위에 적지 않은 파일 안의 SQL은 읽지 않습니다.
- 프로그램 코드의 `DROP TABLE {변수}`처럼 테이블 이름이 전부 변수인 삭제는 보지 않습니다. `SET session_replication_role`을 쓴 SQL 파일이 그 뒤에 원장의 행을 고치는지도 보지 않습니다.
- 프로그램 코드와 셸 스크립트의 SQL은 실행하지 않고 글자로 찾습니다. 다음은 찾아내지 못할 때가 있고, 그때는 `not_checked`도 나오지 않습니다. 이런 문장은 `.sql` 파일에 적어야 판정합니다.
  - 프로그램 문장 여러 개로 이어 붙인 SQL(`sql += ...`, `StringBuilder`, `['GRANT', …].join(' ')`)
  - 권한을 받을 역할을 변수로 넣은 `GRANT`(`TO {role}`), `ON`과 `TO` 사이가 300자를 넘는 `GRANT`(함수 여덟 개쯤부터)
  - 이름을 따옴표로 감싼 `DISABLE TRIGGER "name"`, 이름에 빈칸이 있는 정책과 트리거, 스키마와 이름에 모두 대문자가 든 함수와 원장 테이블(`"Audit"."Add"()`)
  - `search_path`를 `public`처럼 안전하지 않은 값으로 바꾸는 `ALTER FUNCTION`
  - 이 프로젝트의 SQL이 `SECURITY DEFINER` 없이 만드는 함수의 `GRANT`에서, 인자 자리에 넣은 변수의 값에 다른 함수의 이름까지 들어 있는 것(`web.f({types}) TO PUBLIC`)
- `.sql` 파일에서도 함수가 어느 스키마에 있는지 문장만으로 알 수 없으면 `T18`이 통과로 나올 수 있습니다. `ALTER FUNCTION … SET SCHEMA`로 옮긴 함수, 스키마를 적지 않은 `DROP … IF EXISTS` 뒤의 함수, `IF` 안에서 만드는 함수가 그렇습니다. 스키마를 적고 조건 없이 만드세요.
- 서버 설정 가운데 `archive_mode`, `wal_level`, `synchronous_commit`은 보지 않습니다. 데이터 체크섬을 켰는지도 보지 않습니다. 장애가 났을 때 어느 시점까지 복구할 수 있는지는 직접 확인해야 합니다.
- 보호된 테이블의 행을 `INSERT ... SELECT`로 이미 있는 다른 테이블에 옮기는지는 보지 않습니다. 옮긴 테이블에 공장 열이 있으면 `T16`이 그 열로 봅니다.
- 데이터베이스를 직접 고친 내용, 역할의 상속, 실제 데이터는 보이지 않습니다.
- `pass`는 안전하다는 증명이 아닙니다. 이 표에 적힌 것을 찾지 못했다는 뜻입니다.

---

## 표 읽는 법

**범위**의 `일반`은 테이블 이름과 관계없이 PostgreSQL 프로젝트에 적용합니다(`scope: any PostgreSQL project`). `키트`는 이 키트나 그 사본의 테이블과 함수를 알아야 판정합니다(`scope: this kit and copies of it`). 이름이 다른 프로젝트에서는 비슷한 구조를 찾아보고, 찾지 못하면 `not_checked`로 표시합니다.

---

## 1. PostgreSQL 17 코어·튜닝·접속 보안 (`T01`–`T04`)

| ID | 범위 | 심각도 | 무엇을 찾나 | 고치는 기준 | 보지 못하는 것 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `T01` | 일반 | `blocking` | PG 17에서 없어졌거나 PG 18에만 있는 파라미터와 SQL. `vacuum_defer_cleanup_age`, `old_snapshot_threshold`, `io_method`, `io_workers`, `md5_password_warnings`, `pg_aios`, `WITHOUT OVERLAPS`, `PERIOD` 외래 키, `NOT ENFORCED`, `RETURNING old/new`, `STORED` 없는 생성 열, 스키마 없는 `uuidv7()` | PG 17에서 동작하는 표현으로 바꿉니다. | 확장 기능의 버전, 목록에 없는 PG 18 기능, 프로젝트에 없는 `include` 파일(`not_checked`) |
| `T02` | 일반 | `major` | 서버 전역의 `statement_timeout`·`lock_timeout`·`transaction_timeout`, `jit = on`, UTC가 아닌 시간대, `fsync = off`와 `full_page_writes = off`(전원이 끊기면 데이터를 잃거나 망가뜨립니다). `postgresql.conf`, `patroni.yml`, `ALTER SYSTEM`을 봅니다. `fsync`와 `full_page_writes`는 명령줄의 `-c`(아래 설명)에서도 봅니다. `ALTER SYSTEM`은 파일이 실행되는 순서로 보고, 나중에 `RESET`하거나 `DEFAULT`로 되돌리면 없던 것으로 봅니다. | 시간 제한은 `ALTER ROLE ... SET`으로 나누고 `jit = off`, `timezone = 'UTC'`를 둡니다. `fsync`와 `full_page_writes`는 `on`으로 둡니다. 시험용 데이터베이스의 설정 파일이면 두 설정은 지적하지 않습니다. | `ALTER DATABASE ... SET`, 두 설정이 아닌 명령줄 옵션(`-c jit=on` 등), `fsync`를 끄는 짧은 옵션 `postgres -F`. 명령줄의 `-c fsync=${FSYNC}`처럼 값이 파일 밖에서 오거나, `jit`이 적혀 있지 않거나, `include`로 부르는 파일이 프로젝트에 없으면 `not_checked` |
| `T03` | 일반 | `blocking` | 접속 규칙의 `trust`·`md5`·`password`, 모든 주소 허용(`0.0.0.0/0`, `::/0`, `all`), 암호화하지 않는 원격 `host`, `ssl = off`. `pg_hba.conf`, `patroni.yml`의 `pg_hba`, `POSTGRES_HOST_AUTH_METHOD`, 다른 YAML 안의 설정과 명령줄의 `-c`(아래 설명)를 봅니다. `reject` 줄은 지적하지 않습니다. | 사설 대역 `hostssl`과 `scram-sha-256`만 허용합니다. | `pg_hba.conf`가 `include`로 부르는 규칙 파일, `postgresql.conf`가 `include`로 부르지만 프로젝트에 없는 파일, 다른 YAML 안에서 별칭·템플릿으로 쓴 설정, `hba_file`이 가리키지만 프로젝트에 없는 파일(모두 `not_checked`), Ansible 모듈과 Terraform이 만드는 규칙, `initdb`의 `--auth`(`POSTGRES_INITDB_ARGS`), 방화벽 |
| `T04` | 일반 | `major` | 같은 서버의 `postgres_exporter`가 쓸 `127.0.0.1` 규칙, `nobarrier` 마운트 옵션, HugePages 조회 명령 | `127.0.0.1/32` `hostssl` 규칙을 두고 `SHOW shared_memory_size_in_huge_pages`를 씁니다. | 다른 서버에서 도는 exporter의 접속 경로 |

**`postgresql.conf`의 `include`**: `include`, `include_if_exists`, `include_dir`이 부르는 파일을 서버가 읽는 순서로 따라가고, 나중 값을 씁니다. 그 파일이 프로젝트에 없으면 `T01`, `T02`, `T03`은 `not_checked`입니다. 이름이 `postgresql.conf`가 아닌 파일은 PostgreSQL 설정 이름이 둘 이상이거나, `conf.d` 폴더에 있고 모든 줄이 PostgreSQL 설정일 때 읽습니다.

**`patroni.yml`**: 여러 줄로 쓴 형식과 `[a, b]`, `{k: v}` 형식을 모두 읽습니다. `pg_hba`나 `parameters`에 별칭(`*이름`), `<<`, 템플릿(`{{ }}`)을 쓰면 `T02`, `T03`, `T21`은 `not_checked`입니다.

**다른 YAML 안의 설정**: `T03`은 다음도 읽습니다. 설정 값은 `T01`과 `T02`에도 씁니다.

- ConfigMap 등에 글로 넣은 `pg_hba.conf`, `postgresql.conf`, 그 밖의 `*.conf`와 `patroni.yml`
- Helm 값의 `pgHbaConfiguration`, `configuration`, `extendedConfiguration`
- CloudNativePG 등 오퍼레이터의 `postgresql.parameters`와 `pg_hba`
- Compose의 `configs`에서 `content`에 적은 설정, 그리고 모든 줄이 접속 규칙인 글(이름은 무엇이든)

**명령줄**: Compose, 쿠버네티스, Dockerfile, 셸, systemd의 `-c 이름=값`에서 `ssl`, `password_encryption`, `hba_file`, `config_file`(`T03`)과 `fsync`, `full_page_writes`(`T02`)를 봅니다. `--이름=값`은 같은 명령에서 `postgres` 뒤에 적은 것만 봅니다. 다른 이름은 보지 않습니다. `hba_file`과 `config_file`이 가리키는 파일은 이름이 달라도 읽습니다.

시험과 CI에만 쓰는 파일의 설정과 `POSTGRES_HOST_AUTH_METHOD`는 지적하지 않습니다. 어떤 파일인지는 `T15` 설명에 있습니다.

---

## 2. 스키마·교정 제약·파티셔닝 (`T05`–`T08`)

| ID | 범위 | 심각도 | 무엇을 찾나 | 고치는 기준 | 보지 못하는 것 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `T05` | 일반 | `blocking` | 자식이 하나도 없는 파티션 테이블, 파티션 부모에 직접 준 저장 옵션 | 첫 `INSERT` 전에 자식을 만들고, 옵션은 `pg_partition_tree()`의 잎 파티션에 줍니다. | 날짜 범위가 이어지는지, 다음 달 파티션이 있는지, 부모 이름 없이 스크립트나 프로그램 코드가 만드는 파티션(`not_checked`) |
| `T06` | 일반 | `major` | `pg_partman` 4의 문법(`native`, `monthly`, `child_tablename`, `_pYYYY_MM`), `ON ONLY` 인덱스를 붙이지 않은 잎 파티션 | 5.x의 `p_type => 'range'`, `p_interval => '1 month'`를 쓰고 모든 잎에 인덱스를 붙입니다. | 스크립트가 만든 잎마다 인덱스가 붙었는지(`not_checked`) |
| `T07` | 키트 | `major` | 교정 테이블의 기간 겹침을 막는 `EXCLUDE`, 부품 하나가 두 곳에 장착되지 않게 하는 부분 고유 인덱스, TimescaleDB 2.23 이상의 중복 정책 | `EXCLUDE USING gist (equip_id WITH =, valid_period WITH &&)`와 `uq_gen_single_mounted_child`를 유지합니다. | 시작일과 종료일을 열 두 개로 나눈 교정 테이블(`not_checked`) |
| `T08` | 키트 | `minor` | Full은 출하처와 출하 제품을 잇는 두 테이블, Lite는 정정 테이블과 뷰, `ALTER DEFAULT PRIVILEGES`. 이름이 다른 테이블은 시리얼이나 제품 번호 열이 있을 때만 출하 제품 테이블로 봅니다. 수량 단위 열은 세지 않습니다. | `mes.shipments`/`mes.shipment_units` 또는 `trace.event_correction`/`trace.v_effective_event`를 둡니다. 시리얼 없이 나가는 제품은 `mes.shipment_lots`에 적습니다. | 두 테이블의 데이터가 실제로 이어지는지, `mes.shipment_lots`가 있는지 |

---

## 3. 계보 재귀·리콜·인터락·GS1 (`T09`–`T12`)

| ID | 범위 | 심각도 | 무엇을 찾나 | 고치는 기준 | 보지 못하는 것 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `T09` | 일반 | `blocking` | 끝나지 않을 수 있는 `WITH RECURSIVE`, 고정 깊이에서 결과를 자르는 조건, 감싸지 않은 여러 시작점. `CYCLE`, 방문한 값을 모아 비교하는 배열, 식별자만 돌려주는 `UNION`, 조건이 있는 숫자·날짜 나열은 통과합니다. | 경로를 돌려주는 조회에는 `CYCLE`을 둡니다. 단계 수로 자르지 않습니다. | 프로그램 코드 안의 재귀 조회, 계산한 값을 `UNION`으로 거르는 조회(`not_checked`) |
| `T10` | 키트 | `blocking` | 부품 교체에서 탈거된 행이 없어도 새 부품을 장착하는 `INSERT` | `SELECT ... WHERE EXISTS (SELECT 1 FROM unmounted)`로 막습니다. | 탈거와 장착을 따로 실행하는 함수(`not_checked`) |
| `T11` | 일반 | `blocking` | 세션에 남는 `pg_advisory_lock`·`pg_try_advisory_lock`, 0 이하를 막지 않는 시리얼 묶음 함수 | `pg_advisory_xact_lock`을 쓰고 묶음 크기가 0보다 큰지 확인합니다. | 커넥션 풀을 쓰는지 여부 |
| `T12` | 키트 | `major` | `to_date(..., 'YYMMDD')`, Full 파서의 체크 숫자·AI 10/21 길이·중복 AI 검사, Lite 기록 계정의 `FOR UPDATE` | `mes.gs1_yymmdd_to_date()`를 쓰고 파서의 세 검사를 유지합니다. Lite는 `pg_advisory_xact_lock`을 씁니다. | 이름과 구조가 다른 GS1 파서의 정확성(`not_checked`) |

---

## 4. 현장 수집과 배치 적재 (`T13`–`T15`)

현장 수집기가 연결이 끊긴 동안 기록을 쌓아 두었다가 다시 보내는 부분입니다.

| ID | 범위 | 심각도 | 무엇을 찾나 | 고치는 기준 | 보지 못하는 것 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `T13` | 일반 | `blocking` | 매개변수를 준 `SET LOCAL app.plant_id = %s`(구문 오류. 값을 직접 끼워 넣는 `psycopg2`에서는 맞는 문장이라 지적하지 않습니다), 세션 전체에 공장을 남기는 `set_config(..., false)` | `SELECT set_config('app.plant_id', %s, true)`를 씁니다. | 정책이 공장 값을 요구하는데 `set_config`가 보이지 않는 수집기, Python·JavaScript가 아닌 코드(`not_checked`) |
| `T14` | 일반 | `major` | Python `sqlite3` 버퍼의 WAL, 연결마다 둔 대기 시간(`timeout=` 또는 `PRAGMA busy_timeout`), `BEGIN IMMEDIATE`, 폴더 만들기 | 네 가지를 모두 둡니다. 대기 시간은 연결마다 0보다 크게 줍니다. | 어느 연결의 것인지 알 수 없는 `PRAGMA busy_timeout`(아래 설명), `aiosqlite`, JavaScript의 SQLite(모두 `not_checked`), 전원 차단 시험 |
| `T15` | 일반 | `blocking` | `connect_timeout` 없는 `psycopg.connect()`, 파일에 적힌 비밀번호, `COPY` 재전송의 `ON CONFLICT`와 본문 대조 | 접속 제한 시간을 두고, 비밀번호는 환경 변수나 비밀 저장소로 옮깁니다. | 커넥션 풀·SQLAlchemy·JavaScript 드라이버에 제한 시간이 보이지 않으면 `not_checked`. PostgreSQL이나 드라이버의 이름이 없는 코드 파일의 비밀번호, `password`가 아닌 이름의 비밀 |

**`T14`의 대기 시간**: 대기 시간은 연결 하나에만 적용됩니다. 그래서 한 파일에서 여러 번 연결하면 연결마다 따로 판정하고, 대기 시간이 없는 연결의 줄을 알려 줍니다. WAL, `BEGIN IMMEDIATE`, 폴더 만들기는 파일에 한 번 있으면 됩니다.

- **있다고 보는 것**: `sqlite3.connect()`의 `timeout=`이나 둘째 인수, 그리고 같은 함수에서 연결한 뒤 그 변수나 커서로 실행한 `PRAGMA busy_timeout`입니다. 호출을 여러 줄로 써도 됩니다. `self.db = ...`, `with closing(...) as c`, `(c := ...)`도 따라갑니다. `PRAGMA`를 변수에 담아 두거나 목록에 넣고 반복문으로 실행해도 됩니다. 조건문 안의 `PRAGMA`는 실행한 것으로 봅니다.
- **없다고 보는 것**: SQLite가 0으로 읽는 값입니다. 0, 음수, `False`, 0.001초보다 짧은 시간, 2147483초보다 긴 시간, 무한대가 그렇습니다. 연결한 뒤 `PRAGMA busy_timeout = 0`을 실행하면 `timeout=30`이 있어도 지적합니다. 조건문의 한쪽에서만 0으로 바꿔도 지적합니다. SQL 주석이나 `print()`, 로그 문장에 든 `PRAGMA`는 세지 않습니다.
- **변수로 준 값**: 있다고 봅니다. 같은 파일에서 그 변수에 0만 넣었으면 없다고 봅니다. 함수의 매개변수이면 같은 파일에서 그 함수를 부르는 곳까지 봅니다. 부르는 곳에 따라 0일 수도 있으면 `not_checked`입니다.
- **알 수 없는 것(`not_checked`)**: `PRAGMA`가 연결을 인수로 받는 함수, 함수가 돌려준 연결, 다른 메서드에 있거나 여러 연결을 도는 반복문에 있으면 어느 연결의 것인지 알 수 없습니다. 이때 대기 시간이 따로 없는 연결은 판정하지 않습니다. 함께 쓰는 다른 파일에 그런 `PRAGMA`가 있을 때도 같습니다. 파일에 연결이 하나뿐이면 그 연결의 것으로 봅니다. 메모리에 연 것도 연결 하나로 셉니다. 설정을 `**options`로 주거나 `sqlite3.connect`를 부르지 않고 다른 함수에 넘겨도 판정하지 않습니다. `sqlite3.Connection`에서 만든 클래스, `getattr(sqlite3, ...)`로 연 것도 그렇습니다. `connect()`에 `timeout=`을 직접 적으면 판정할 수 있습니다.
- **보지 않는 연결**: 메모리에 여는 `:memory:`와 `uri=True`를 준 `mode=ro`입니다. `os.environ.get("DB", ":memory:")`처럼 파일일 수도 있으면 봅니다. 조회만 하는 파일도 보지 않습니다.

`T15`가 비밀번호로 보는 것은 다음과 같습니다.

- 연결 URL의 `user:비밀번호@`, 연결 문자열의 `password=`
- `PGPASSWORD`, `POSTGRES_PASSWORD`에 직접 적은 값. 쿠버네티스의 `name:`·`value:` 두 줄 형식과 `${변수:-기본값}`의 기본값도 봅니다.
- PostgreSQL을 쓰는 코드의 `password`, `db_password`, `dbPassword` 등에 직접 적은 값. 형을 함께 쓴 `password: str = "..."`도 봅니다.
- 그 코드에 적은 기본값: `getenv("DB_PASSWORD", "...")`의 둘째 값, `||`·`??`·`or` 뒤의 값, `z.string().default("...")`이나 `str({ default: "..." })`의 값, 셸의 `${DB_PASSWORD:-...}`. 환경 변수가 없으면 그 값을 쓰기 때문입니다.
- `ALTER ROLE`·`CREATE USER` 등 SQL의 `PASSWORD '...'`
- YAML, `properties`, `ini`, `toml`의 `password` 항목. 같은 묶음에 `host`, `port`, `url` 등이 있거나 파일이 데이터베이스를 가리킬 때만 봅니다.
- 키트의 `ChangeMe_*` 견본 값이 그대로 남은 곳

`changeme`, `password`, `secret`처럼 약한 값도 비밀번호입니다. 그 값으로 띄운 데이터베이스는 실제로 그 비밀번호를 받습니다.

지적하지 않는 것은 환경 변수(`${DB_PASSWORD}`, `os.environ`), 명령 결과(`$(...)`), 빈 값, 자리 표시(`REPLACE_WITH_...`, `<...>`, `{{...}}`, `%(...)s`), 비밀 저장소를 가리키는 값(`!vault`, `vault:`, `ENC(...)`), 이미 해시한 값(`SCRAM-SHA-256$...`)입니다. 번역 파일의 `password: 비밀번호`나 코드의 `password: 'Password'` 같은 화면 문구, `password: x ? 'set' : 'missing'`처럼 있는지만 알리는 말, `config.get("db", "password")`처럼 묶음과 항목의 이름을 적은 호출, `dbPassword: 'DB_PASSWORD'`처럼 변수 이름을 적은 값, SealedSecret의 `encryptedData`에 든 암호문도 지적하지 않습니다. 데이터베이스와 함께 있지 않은 `password` 항목, 시험·예제 폴더와 `.github` 폴더의 파일, CI 파일(`.gitlab-ci.yml`, `azure-pipelines.yml`, `bitbucket-pipelines.yml` 등), `compose` 바로 뒤에 `test`, `testing`, `integration`, `ci`, `e2e`를 붙인 시험용 Compose 파일(`docker-compose.test.yml`, `compose.ci.yaml` 등)은 지적하지 않고 개수와 파일 이름만 `evidence`에 적습니다. 찾은 비밀번호는 결과에 다시 쓰지 않습니다. 이름이 `password`가 아닌 비밀(API 키 등)은 찾지 않습니다. 코드는 그 파일 안에 PostgreSQL이나 그 드라이버의 이름이 있을 때만 찾습니다. 설정만 모아 둔 코드 파일에 그 이름이 없으면 비밀번호가 있어도 지적하지 않습니다.

---

## 5. ALCOA+ 감사 원장·다중 공장 RLS (`T16`–`T19`)

| ID | 범위 | 심각도 | 무엇을 찾나 | 고치는 기준 | 보지 못하는 것 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `T16` | 일반 | `blocking` | 공장·사업장 열이 있는 테이블의 `ENABLE`·`FORCE ROW LEVEL SECURITY`, 모든 행을 여는 정책, `NULLIF` 없는 `current_setting()` 형 변환, 접속 역할의 `BYPASSRLS`·`SUPERUSER`. 열 이름은 `plant_id`, `plant_cd`, `"plantId"`, `tenantId`, `site_code`, `공장코드` 등을 알아봅니다. 이 프로젝트의 정책이 `current_setting()` 값과 비교하는 열도 공장 열로 봅니다. 로그인한 사람과 비교하는 열(`assigned_to = current_user`)과 하위 조회나 함수로 권한을 묻는 설비·문서 번호 열은 세지 않습니다. 회사·사업장·지점·창고·부서 열은 하위 조회나 함수로 물어도 셉니다. `company_no`, `company_code`, `org_id`, `site_name`, `법인번호`는 거래처나 주소의 열일 때가 많으므로, 정책이 그 열로 행을 나눌 때만 봅니다. `CREATE TABLE ... AS`와 `SELECT ... INTO`로 만든 복사본도 같은 기준으로 봅니다. 모든 행을 여는 정책은 `true`, `plant_id = plant_id`, `plant_id IS NOT NULL`, `NOT false`, 설정값이 없을 때 참이 되는 `... IS NULL OR ...` 등입니다. 모든 공장 테이블을 켜는 반복문보다 나중에 만들었거나 나중에 공장 열을 더한 테이블도 지적합니다(아래 설명). | 모든 공장 테이블과 직접 열리는 잎 파티션에 `NULLIF(current_setting('app.plant_id', true), '')::smallint` 정책을 둡니다. | 공장 열은 있지만 RLS가 전혀 없는 다른 프로젝트, 공장 열과 비슷한 이름(`mfg_plant_ref` 등), 공장 열을 접속자 값과 비교하지 않는 정책, 공장 열(키트의 `site_code`는 제외)을 더한 Lite 프로젝트, 공장 열 없이 보호된 테이블의 행을 옮긴 복사본, 보호된 테이블을 담은 구체화된 뷰, `security_invoker` 없이 보호된 테이블을 읽는 뷰, `ALTER DEFAULT PRIVILEGES`로 다른 역할이 직접 읽을 수도 있는 보호되지 않은 파티션(각각 `not_checked`). 모든 행을 여는 정책을 받은 테이블 소유자가 로그인할 수 있는 역할인지 파일에 없을 때도 `not_checked`입니다. `pg_dump`로 만든 파일에는 역할이 없습니다. 구체화된 뷰에는 PostgreSQL이 RLS를 걸지 못합니다. `REVOKE`로 조회 권한을 거두고 다시 주지 않은 뷰와, 공장 구분 없이 합계만 담은 뷰는 묻지 않습니다. 무엇을 합계로 보는지는 [뷰 설명](#t16-views)에 있습니다. 정책 안 하위 조회의 내용이 맞는지, 역할의 상속 |
| `T17` | 일반 | `blocking` | 해시 체인 감사 원장의 읽기 전용 공장 정책, 원장에 건 `FORCE` | `SELECT` 전용 정책을 두고 `FORCE`는 걸지 않습니다. | 해시 체인이 없는 감사 테이블, 프로그램 코드에서 바꾸는 원장 정책(각각 `not_checked`) |
| `T18` | 일반 | `blocking` | `SECURITY DEFINER` 함수의 `search_path` 고정과 `PUBLIC` 실행 권한. 속성의 위치와 줄바꿈, `ALTER FUNCTION`, 나중에 다시 준 권한까지 봅니다. 함수와 프로시저를 따로 셉니다. | `SET search_path = pg_catalog, pg_temp`로 고정하고 `REVOKE EXECUTE ... FROM PUBLIC`을 둡니다. 다른 스키마를 넣을 때는 `pg_temp`를 맨 뒤에 둡니다. 프로시저는 `ON ALL FUNCTIONS`로 닫히지 않으므로 `ON ALL ROUTINES`를 쓰고, 한 스키마에만 준 기본 권한은 그 `GRANT` 문장을 지우거나, 함수마다 `REVOKE EXECUTE ON FUNCTION … FROM PUBLIC`을 적습니다. | 이름 없이 모든 함수를 도는 `REVOKE`·`GRANT`·`ALTER FUNCTION` 반복문(`not_checked`), 함수 본문이 안전한지, `search_path`에 넣은 스키마에 누가 쓸 수 있는지 |
| `T19` | 일반 | `major` | 해시 체인 원장의 `UPDATE`·`DELETE`·`TRUNCATE`를 막는 트리거, 끝부분 삭제까지 보는 점검 조회. 트리거는 하나든 여럿이든, 사건 순서가 어떻든 됩니다. 함수가 예외를 내지 않으면 막는 것으로 세지 않습니다. | 세 동작을 모두 막고, 매일 `last_seq`/`last_hash`와 대조합니다. | 권한만으로 막는 원장, 프로그램 코드나 따라가지 못한 SQL이 트리거·트리거 함수·`session_replication_role`을 바꾸거나 원장을 지우는 경우, 설정값 등의 조건에 따라 변경을 통과시키는 트리거 함수(각각 `not_checked`. 이때 전체 결과도 `incomplete`입니다), 원장에 기록을 남기는 트리거가 없거나 꺼졌는지, 슈퍼유저의 변경 |

<a id="t16-loop"></a>
**`T16`의 반복문**: 카탈로그에서 공장 테이블을 찾아 행 수준 보안을 켜는 반복문은 **실행할 때 있던 테이블만** 보호합니다. 키트에서는 `sql/05_rls_and_grants.sql`이 그렇습니다. 나중에 만든 테이블은 모든 공장의 행이 보입니다. 테이블이 먼저 있었어도 공장 열을 나중에 더했거나 열 이름을 나중에 바꿨으면 같습니다.

- **순서를 알 때**: 같은 파일의 뒤쪽, 번호나 날짜가 더 큰 파일, 설치 스크립트가 더 늦게 부르는 파일에서 만든 테이블입니다. 자기 이름으로 `ENABLE`·`FORCE ROW LEVEL SECURITY`와 정책을 두지 않았으면 지적합니다. 테이블을 반복문보다 앞 파일로 옮기거나, 그 세 문장을 테이블 바로 뒤에 적거나, 반복문이 든 파일을 마지막에 한 번 더 실행하면 됩니다. 새 테이블을 보호할 수도 있는 이벤트 트리거가 있으면 `not_checked`입니다.
- **순서를 모를 때**: 번호가 없고 한 설치 스크립트가 부르지도 않는 파일들입니다. 반복문이 보호했는지 알 수 없으므로 `not_checked`입니다. 파일 이름에 번호를 붙이거나, 설치 스크립트 하나에 `\ir`로 적으면 판정합니다. 공장 테이블을 모두 한 파일에서 만들면 반복문은 그 뒤에 실행한 것으로 봅니다.
- **파티션**: 부모 테이블로 읽으면 부모의 정책이 적용됩니다. 그래서 반복문보다 나중에 만든 파티션은 다른 역할이 직접 읽을 수 있을 때만 알립니다. `GRANT`로 연 파티션은 지적합니다. `ALTER DEFAULT PRIVILEGES`로 열릴 수 있는 파티션은 `not_checked`입니다. 이 권한은 명령을 실행한 역할이 만든 테이블에만 붙는데, 누가 만드는지는 파일에 없을 때가 많기 때문입니다. `DETACH PARTITION`으로 떼어 낸 파티션은 보통 테이블로 봅니다.

<a id="t16-views"></a>
**`T16`의 뷰**: 보통 뷰는 **뷰 소유자의 권한으로** 테이블을 읽습니다. 그래서 정책은 조회한 사람이 아니라 소유자에게 적용되고, 조회한 사람에게 다른 공장의 행이 보일 수 있습니다. 소유자도 정책에 묶이는지는 파일로 알 수 없으므로 `not_checked`입니다. `CREATE VIEW ... WITH (security_invoker = true)`로 만들거나 `ALTER VIEW ... SET (security_invoker = true)`를 두면 조회한 사람에게 정책이 적용됩니다(PostgreSQL 15 이상).

- **묻는 뷰**: 다른 역할이 읽을 수 있는 뷰입니다. `GRANT`, `ALL TABLES IN SCHEMA`, `ALTER DEFAULT PRIVILEGES`로 준 권한을 봅니다. 그런 뷰를 다시 읽는 뷰도 묻습니다. `CREATE OR REPLACE VIEW`에 옵션을 다시 적지 않으면 PostgreSQL이 옵션을 지우므로 묻습니다.
- **묻지 않는 뷰**: 옵션이 있는 뷰, 공장별로 나누지 않는 테이블의 뷰, 아무에게도 권한을 주지 않은 뷰, `WHERE`나 안쪽 조인의 `ON`에서 공장 열을 접속자 값과 비교하는 뷰, 공장 구분 없이 합계만 내는 뷰입니다. 테이블이 여럿이면 테이블마다 비교하거나 공장 열로 이어야 합니다. 정책이 적용되는 보통 역할이 소유한 뷰도 묻지 않습니다. 그 역할이 테이블의 소유자이면 `FORCE`가 있을 때만 그렇습니다.
- **합계로 보지 않는 것**: 행마다 값이 남는 창 함수(`OVER`), 값을 모두 늘어놓는 `string_agg`·`array_agg`·`json_agg`, 가장 크거나 작은 시리얼·로트 번호입니다. `UNION`의 한쪽만 합계이거나 합계를 행과 조인해도 묻습니다.
- **보지 못하는 뷰**: 프로그램 코드로 만든 뷰와, `EXECUTE`로 만들면서 이름을 실행할 때 정하는 뷰입니다. 그렇게 준 조회 권한도 보지 못합니다. 이때는 `not_checked`도 나오지 않습니다. 문장 전체가 글자로 적힌 `EXECUTE 'CREATE VIEW ...'`는 읽습니다.

---

## 6. HA·풀링·백업·모니터링 (`T20`–`T24`)

| ID | 범위 | 심각도 | 무엇을 찾나 | 고치는 기준 | 보지 못하는 것 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `T20` | 일반 | `blocking` | 1.26.1보다 낮은 PgBouncer(`CVE-2026-107350`), `md5`·`trust`·`plain`·`any` 인증, `transaction` 모드의 `server_reset_query`, 비밀번호 조회 함수의 `NOT rolsuper`와 만료 검사 | 1.26.1 이상과 `scram-sha-256`을 쓰고 두 검사를 둡니다. | 설치된 실제 버전, `%include` 파일과 `auth_type = hba`(`not_checked`) |
| `T21` | 일반 | `blocking` | `patroni.yml`의 `ssl`, 한 번만 쓰이는 `bootstrap.pg_hba`, `basebackup`에 빠진 `waldir` | `ssl`은 `postgresql.parameters`에, 접속 규칙은 `postgresql.pg_hba`에 두고 `waldir`을 맞춥니다. | DCS에 이미 저장된 설정, 별칭이나 템플릿으로 쓴 부분(`not_checked`) |
| `T22` | 일반 | `major` | 8자를 넘거나 `#`·`!`이 든 Keepalived 비밀번호, 짧은 pgBackRest 보존, `compress-type=zstd`, 섞인 DB·백업 서버 설정, `archive_mode` 복구 옵션 | 28일 복구용으로 `repo1-retention-full=5`, `compress-type=zst`, `--archive-mode=off`를 씁니다. | 백업 주기, 실제로 복구되는지 |
| `T23` | 일반 | `major` | `postgres_exporter`의 폐기 예정 환경 변수, `--datasource.uri`에 붙은 `postgresql://` | `--datasource.uri="host:port/db?..."` 형식을 씁니다. | exporter의 버전 |
| `T24` | 일반 | `major` | `pg_replication_lag`(없는 지표), `on (instance)` 없이 묶은 복제 슬롯 경고 | `pg_replication_lag_seconds`와 `and on (instance)`를 씁니다. | 템플릿이나 별칭이 든 `{...}` 형식의 YAML(`not_checked`), 경고가 실제로 울리는지 |
