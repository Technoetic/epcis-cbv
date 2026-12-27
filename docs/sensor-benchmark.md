# 센서 시계열 회귀 벤치마크

`npm run benchmark:sensor`는 PostgreSQL, 외부 API, npm 의존성 없이 동작합니다.
검증용 합성 EPCIS 출하 6건에서 임계값을 선택하고, 겹치지 않는 별도 12건에서 비교합니다.
출하에는 순간 급등, 지속 이탈, 정상 변동, 정상 제상, 관측 누락 및 불규칙 표본이 포함됩니다.
이 데이터는 실제 제품 허용 온도나 기준을 나타내지 않습니다.

- **현행 기본 및 보정 k-NN:** 기존 `sensorTraceAnomaly`를 그대로 호출합니다. 기본 임계값 2.5 외에 검증용 임계값을 보정한 대조군을 둡니다.
- **비겹침 k-NN:** 같은 측정점이 들어 있는 창은 이웃 후보에서 제외합니다. 유효한 이웃이 `k`개 미만인 창은 채점하지 않습니다. 이 옵션은 벤치마크에서 명시적으로 설정하며 기존 기본값을 바꾸지 않습니다.
- **이동 중앙값/MAD:** 바로 앞의 8개 관측만 참조하고, 센서 단위의 고정 분산 하한을 둡니다. 잇따른 경보점은 한 구간으로 묶습니다.

회고 모드에서 예측과 정답이 시간상 겹치면 탐지로 셉니다. 어떤 정답과도 겹치지 않는 경보를 오경보로 세고, 전체 출하 건수로 나눕니다. 구간이 길어지는 불이익을 직접 반영하지 않는 기본 지표이므로, 규격 시험이나 [Tatbul 외 구간 평가지표](https://papers.neurips.cc/paper_files/paper/2018/hash/8f468c873a32bb0619eaeb2050ba45d1-Abstract.html) 구현과 동일하지 않습니다. TIME_GAP은 별도로 기록하며 온도 이상 탐지 점수에 합치지 않습니다. 보정에는 구간 재현율과 경보 중첩 정밀도의 조화평균을 쓰며 동률이면 오경보가 적은 후보, 그다음 낮은 임계값을 고릅니다.

재생 모드는 매 관측 시각까지 도착한 표본만 다시 계산합니다. 처음 겹치는 경보가 나타난 시각에서 정답 시작 시각을 빼서 지연을 구합니다. 지연 중앙값은 탐지 건만 대상으로 하므로 미탐과 이탈 종료 전 탐지 건수를 함께 보세요. 관측 시각과 수신 시각이 같다고 가정하는 오프라인 재생이며 운영 실시간 감시 기능은 아닙니다.

## 외부 라벨 데이터 검증

[TSB-UAD 논문](https://www.vldb.org/pvldb/vol15/p1697-paparrizos.pdf)과 [공개 벤치마크](https://github.com/TheDatumOrg/TSB-UAD)를 참고했습니다. 외부 데이터는 포함하거나 자동 다운로드하지 않습니다. 사용권을 확인한 온도 시계열을 아래 형식으로 변환해 비교할 수 있습니다. 온도 값은 섭씨, `t`와 라벨 경계는 같은 기준점에서 센 정수 분입니다. 입력은 최대 12건, 건당 96점이며 양 끝이 포함된 라벨은 정렬돼 있고 서로 겹치지 않아야 합니다. 외부 데이터로 임계값을 다시 고르지 않습니다.

```json
[
  {
    "id": "example",
    "points": [{"t": 0, "value": 4.1}, {"t": 10, "value": 8.7}],
    "labels": [{"start": 10, "end": 10}]
  }
]
```

```text
npm run --silent benchmark:sensor -- --input 내-라벨-자료.json > sensor-benchmark.json
```

`내-라벨-자료.json`은 위 형식으로 만든 여러분의 파일입니다. Windows PowerShell 5.1에서는 `>` 대신 [Out-File로 저장](results.md#save)하세요.

**합성 비교 결과:** 임계값을 보정한 현행 방식과 비겹침 방식 모두 이탈 4건을 탐지했고, 각각 출하당 오경보 0.33건이었습니다. 이동 중앙값/MAD는 이탈 4건과 출하당 오경보 0.67건이었습니다. 이 작은 표본에서 비겹침 방식의 개선은 확인되지 않아, 현행 기본값을 유지합니다. 이 수치를 현장 성능이나 적합성 판정으로 사용하지 않습니다.

## v0.8.0에서 보고서에 더한 항목

기존 4개 메서드의 임계값 선택과 수치(`knn-current-default` 임계 2.5·이탈 4/4·경보 10·정밀도 0.6·오경보 0.3333, `knn-no-overlap` 경보 8·정밀도 0.5, `rolling-median-mad` 정밀도 0.3333)는 v0.7.0과 같고, 아래 키가 추가로 붙습니다. 기본 탐지값이나 경보 집합은 바꾸지 않습니다.

- **`hygiene`·`errorAsZero`·`scoreable`** (`evaluate()`): `hygiene.missingData`(TIME_GAP 경고 수·미채점 출하 수·`insufficient` 수), `hygiene.deviation`(이탈 라벨·탐지·미탐), `hygiene.nonTarget`(라벨 없는 출하와 그 오경보). 기존 `intervalRecall`·`falseAlertsPerShipment`은 누락·미채점 출하를 0점으로 포함한 `errorAsZero` 분모임을 명시하고, 미채점 출하를 분모에서 제외한 `scoreable`을 나란히 보고합니다. `byShipment[]`에는 `unscoredReason`과 `class`(`data_gap` | `deviation` | `none`)가 붙습니다. 합성 holdout 12건은 모두 채점되므로 두 값이 같고, `TIME_GAP` 경고는 2건(`missing-35`, `missing-65`)입니다.
- **`leakageAudit`** (외부 `--input`이 있을 때만): 외부 시계열을 합성 보정 6건·holdout 12건 및 외부 입력끼리 내용 지문(`seriesDigest`, `labelDigest`, 연속 8점 창 지문)으로 대조합니다. 플래그 어휘는 `EXACT_DUPLICATE_SYNTHETIC`, `PREFIX_OVERLAP_SYNTHETIC`, `DUPLICATE_EXTERNAL`, `SHARED_WINDOW_BETWEEN_FIXTURES`입니다. 플래그가 붙은 픽스처는 분모에서 지우지 않고 0점 처리하며(정답 인정 안 함, 경보 무시) `clean`/`cleanByMethod`와 `flaggedRate`를 함께 냅니다. 값 하나만 고쳐도 피할 수 있으므로 실수로 섞인 자료를 찾는 기본 점검이지 보안 장치가 아닙니다. 어떤 무편향 추정치도 제공하지 않습니다.
- **`scoreAxes`·`knn-score-z`**: `knn-score-z`는 `knn-current-default`와 같은 임계·경보에 `scoreAxes:true`만 더한 리포트 전용 비교 메서드입니다. `z=(S−m(L))/(0.5·m(L))`의 `m(L)`은 같은 호출 안의 채점 창 또는 `calibration` 입력에서 `(L, kthDistance)` 표본이 20건 이상이고 **길이 구간이 2개 이상**일 때만 구간별 중앙값 선형 보간으로 만듭니다. v0.9.0의 합성 보정 6건을 합산하면 공백을 넘는 창 3개를 제외해 표본은 195개, 구간 길이는 두 종류입니다. 각 출하 건을 독립적으로 평가하므로 서로 다른 출하의 표본은 보정에 공유하지 않습니다. 기본 합성 평가에서는 `calibrated:false`, `uncalibrated:true`, `disagreementCases:0`, `compared:0`입니다. `scoreBands {high, medium}`를 명시하고 보정된 경우에만 `high`/`medium`/`low`(경계값 포함)를 매기며 미설정 시 `uncalibrated`, 보정 전에는 `unknown`입니다.
- **`truncationMonotonicity`** (관찰값, 게이트 아님): 합성 holdout(+외부) 각 출하에 대해 `k∈{1,2,3}`, `windowSize∈{2,3,4}`, `step∈{1,2}`, 점 접두사 길이(전체·48·32·24·16), `excludeOverlappingNeighbors∈{false,true}`를 한 번에 하나씩 바꿔 경보 구간 집합을 비교합니다. 좁힌 설정이 넓은 설정에 없던 경보 구간을 새로 만들면 `nonMonotoneCases`에 기록합니다. 기본 합성 holdout에서 확인 수 108건 중 24건(prefixLength 6, k 2, windowSize 10, step 4, excludeOverlappingNeighbors 2)이 관찰됩니다.

**한계:** `sensorTraceAnomaly`의 점수는 현재 호출 범위(시간 창·뿌리·`k`·`step`)의 채점 창 중앙값으로 정규화하므로, 일부 창만 잘라 계산한 결과는 전체 창 결과의 접두사가 아닙니다. 위 스윕은 이 비단조성을 관찰값으로 남길 뿐 기본 탐지값을 바꾸지 않습니다. 합성 수치는 현장 성능·GS1 인증·제품 적합성 판정이 아닙니다.

<a id="time-gaps"></a>
## v0.9.0 공백 양쪽의 측정값 분리

같은 기기·측정 유형·성분·단위에서 양의 관측 간격 중앙값에 `timeGapFactor`(기본 3)를 곱한 값보다 **큰** 간격을 경계로 삼습니다. 간격이 같은 시각의 중복이나 단위 혼재는 기존 검토 절차를 따릅니다.

| 길이 4, 이웃 2, 이동 폭 1 | 후보 창 | 공백을 넘는 창 | 남은 창 | 실제 채점 |
|---|---:|---:|---:|---:|
| 1분 간격 8개, 중앙 간격만 3분 | 5 | 0 | 5 | 5 |
| 같은 값과 순서, 중앙 간격만 4분 또는 60분 | 5 | 3 | 2 | 0 |

공백이 있을 때 `gapAudit`의 `candidateWindows`, `excludedCrossGap`, `retainedWindows`, `scoredWindows`가 이 순서의 집계입니다. 이동 폭의 시작점은 원래 시계열에서 유지합니다. 창 하나가 여러 공백을 지나도 한 번만 제외합니다.

기본 점수는 구간 안에서만 정규화하고 유클리드 또는 DTW 거리를 계산합니다. 구간마다 `minPoints`와 이웃 수 조건을 적용하고 경보 병합도 구간 안에서 끝냅니다. `series[].segments`에 구간의 길이, 상태와 창 수가 남습니다. 일부 구간이 충분해도 다른 구간은 `insufficient`일 수 있습니다. 모든 구간의 표본이 부족하면 상위 `insufficient`도 참입니다.

선택 기능 `--score-axes`에서 분리된 시계열의 `axes.L`은 `null`입니다. 개별 구간과 이상 구간은 각 구간의 길이를 사용합니다. 보조 지표 `z`의 보정 분포에는 같은 호출의 여러 구간 또는 명시한 보정 표본이 들어갈 수 있습니다. 기본 점수와 경보에는 영향을 주지 않습니다. 이 합성 사례로 현장 오탐률을 추정할 수 없습니다.

## v0.14.0 접두사 단조 FOCuS 온라인 탐지와 간격 가중 통계

기존 k-NN 및 이동 중앙값/MAD 메서드의 임계값과 수치는 그대로 유지하면서, 인과형 온라인 변화점 탐지기 **`focus-online`**(Dilillo 외 `arXiv:2312.08817` Poisson-FOCuS 및 Romano 외 `arXiv:2110.08205` / JMLR 2023 Gaussian-FOCuS 패턴)과 불규칙 표본용 **`--interval-weighted`** 통계(`arXiv:1304.6616`)를 옵트인으로 추가했습니다.

- **`focus-online`**: 초반 `warmup`(기본 6) 표본으로만 중앙값·MAD 기준선을 고정하고, 이후 매 시점마다 과거 정보만으로 2차 로그우도 상한 포락선(FOCuS)을 갱신하며 경보 후 즉시 재무장합니다. `benchmark-sensor.cjs`의 `focusPrefixMonotonicity` 블록은 holdout 12건의 모든 접두사 길이 `1..N-1`(총 420회)에서 소급 경보 생성·취소가 **0건**임을 검증합니다.
- **합성 holdout 비교 (`focus-online`, 보정 임계값 10)**: 이탈 재현율 1.0000(4/4), 중앙 탐지 지연 0분, 경보 중첩 정밀도 0.4000(출하당 오경보 0.5000 — 주기적 제상 구간 `+2.3°C`가 기준선 대비 실제 평균 이동으로 감지됨). 제상 패턴 모델링은 범위 밖이며, 이 수치는 현장 성능이나 제품 적합성 판정이 아닙니다.
- **`--interval-weighted`**: 사다리꼴 인접 시간 간격 가중치로 시간 가중 평균·표준편차·Kish 유효 표본 수(`effectiveSampleSize`)와 표본 불규칙도(`samplingIrregularity`)를 보고해 군집 표본 편향을 정량화합니다. 기본 k-NN 경보 집합에는 영향을 주지 않습니다.


<a id="source-audit"></a>
## v0.16.0 센서 출처와 점 관측 범위

`deviceID`가 없으면 같은 측정 유형·성분·단위여도 같은 기기로 가정하지 않습니다.
보고서의 `deviceID`가 메타데이터보다 우선합니다. 장소는 출처 검토 단서이며 기기 식별자가 아닙니다.
식별된 하나의 기기가 장소를 옮겨도 별도 기기로 나누지 않습니다. ID가 실제 기기의 것인지는 검증하지 않습니다.

구간 평균(`meanValue`만 있음)은 점 관측(`value`)과 다릅니다. 구간만 있고 점 시각이 없는 값도
구간 끝이나 시작의 점으로 가정하지 않습니다. 시간은 보고서 시각, 메타데이터 시각, 구간이 없을 때의
사건 시각 순서로 정합니다. 사건 시각의 대용은 실제 계측 시각을 보증하지 않습니다.

제외된 수치 보고서는 `sourceAudit`의 건수와 최대 64개 위치 예시로 확인합니다.
`SENSOR_SOURCE_UNKNOWN`, `SENSOR_AGGREGATE_NOT_POINT`, `SENSOR_POINT_TIME_UNRESOLVED`가
동시에 해당할 수 있으므로 사유별 합은 제외 건수보다 클 수 있습니다. `reviewRequired:true`는
채점 가능한 다른 시계열이 있더라도 남습니다. `insufficient`는 어떤 점 시계열이라도 채점했는지의
기존 의미이며, 전체 관측 완전성을 뜻하지 않습니다. `prefixMonotonic`은 채점 대상 시계열에 한하며
시계열이 없으면 false입니다. 기존 경보는 원본으로 재계산하세요.

```sh
node scripts/epcis.cjs contracts sensorTraceAnomaly --file capture.json --method focus-online --fail-on-review
```

JSON은 표준 출력에 남고, 검토 사유는 표준 오류로 알립니다. 선택 옵션 `--fail-on-review`는
이상 신호·표본 부족·출처 미확인 등 검토할 것이 있을 때 2로 종료합니다. 물리적 부적합 판정은 아닙니다.

합성 대조군: 3°C와 8°C가 각각 일정한 별도 위치의 8점씩 총 16점. v0.15.0은 기기 ID가 없을 때
한 계열로 합쳐 FOCuS 변화점 1건을 냈습니다. v0.16.0은 16점 미채점 및 검토 필요로 표시합니다.
기기 ID가 각각 확인된 대조군은 두 계열/경보 0건, 같은 명시 기기가 장소를 옮기며 3→8°C로
변한 대조군은 한 계열/경보 1건입니다. 합성 실험이며 실제 현장 오경보율이나 개선율을 뜻하지 않습니다.

<a id="v0170-sensor"></a>
## v0.17.0 주기 제상 분리, PDRS 선형 분할, 다중 센서 드리프트 및 VUS 지표

기존 6개 벤치마크 메서드(`knn-current-default`, `knn-current-tuned`, `knn-no-overlap`, `rolling-median-mad`, `focus-online`, `knn-score-z`)의 임계값과 수치는 그대로 유지하면서 아래 옵트인 기능과 관찰 지표를 추가했습니다.

- **`--periodic-defrost` (`focus-periodic-defrost`)**: 멀티-인스트루먼트 GLS + Baluev 분석적 FAP 상한(`arXiv:0711.0330`, `arXiv:2608.20436`)과 1-노름(L1)·위상 폴딩 주기 중앙값(`arXiv:2405.12324`)으로 반복 제상 주기를 분리합니다. 합성 holdout 12건에서 `focus-periodic-defrost`(임계값 10)는 이탈 재현율 1.0000(4/4), 오경보 0건(정밀도 1.0000)을 기록했습니다. 주기 추정이 전체 창을 사용하므로 `prefixMonotonic`은 `false`로 보고합니다.
- **`--method pdrs-linear`**: `O(N)` 단일 패스 버스트 분할(`arXiv:2605.02843`)입니다. 합성 holdout 12건(임계값 2.5)에서 재현율 1.0000(4/4), 정밀도 0.4000(출하당 오경보 0.5000)입니다.
- **`--cross-sensor-drift`**: 같은 측정 유형·성분·단위를 공유하는 명시적 다중 `deviceID` 계열의 겹치는 구간(공백 건너뛰기 없음)에서 상관·오프셋·앙상블 잔차를 비교해(`arXiv:2505.06368`, `arXiv:2502.15074`) 공통 이탈(`corroborated_excursion`)과 단일 기기 드리프트(`single_device_drift`, `SINGLE_DEVICE_DRIFT` 경고)를 구분합니다.
- **`vusMetrics`**: [Paparrizos 외 PVLDB 2022](https://doi.org/10.14778/3551793.3551830)의 수학 정의를 클린룸으로 구현한 VUS-ROC / VUS-PR 구간 지표(양성 라벨 출하 기준)를 `benchmark-sensor.cjs` 관찰 블록으로 기록합니다. 합성 비교 수치이며 실제 현장 성능이나 제품 적합성 판정이 아닙니다.
