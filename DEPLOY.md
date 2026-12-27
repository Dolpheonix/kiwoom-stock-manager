# AWS EC2에 올리기

이 문서대로 하면 아래와 같은 구성이 됩니다.

```
브라우저 ──HTTPS(443)──> Caddy ──> node server.js (127.0.0.1:3000) ──> 키움 REST API
                         (인증서 자동)   (아이디/비밀번호 확인)
```

- 대시보드 서버(Node)는 서버 안쪽(127.0.0.1)에만 열고, 바깥에서는 Caddy를 거쳐 HTTPS로만 들어옵니다.
- 계좌 정보가 그대로 보이는 화면이라 `DASHBOARD_PASSWORD`로 접속 비밀번호를 겁니다. 로그인에 10번 틀리면 그 IP는 15분 동안 막힙니다.

## 비용 미리 확인

- 이 앱은 메모리를 적게 써서 `t3.micro`나 `t4g.micro`(1GB)면 충분합니다.
  - 프리 티어 대상인 인스턴스 유형은 계정이 만들어진 시기에 따라 다릅니다. 콘솔에서 인스턴스 유형을 고를 때 붙는 **"프리 티어 사용 가능"** 표시를 확인하세요.
- AWS는 공인 IPv4 주소(탄력적 IP 포함)에 시간당 요금을 받습니다. 프리 티어나 크레딧이 이 요금을 덮는지는 계정마다 다르니 결제 콘솔에서 확인하세요.
- 예상치 못한 요금을 막으려면 **Billing → Budgets**에서 월 예산 알림(예: 1달러)을 걸어 두세요.

## 1. 인스턴스 만들기

리전은 오른쪽 위에서 **아시아 태평양(서울) ap-northeast-2**를 고릅니다. 그다음 EC2 → **인스턴스 시작**을 누릅니다.

1. **AMI**: Ubuntu Server 24.04 LTS를 고릅니다.
   - `t4g.micro`를 쓸 경우에는 64비트(Arm) 버전을 고릅니다.
2. **인스턴스 유형**: `t3.micro` 또는 `t4g.micro`를 고릅니다.
3. **키 페어**: 새로 만들고 `.pem` 파일을 내려받습니다(예: `stock-key.pem`).
4. **네트워크 설정 → 보안 그룹 생성**: 인바운드 규칙을 아래처럼 정합니다.

   | 유형 | 포트 | 소스 |
   |---|---|---|
   | SSH | 22 | **내 IP** (0.0.0.0/0으로 열지 않음) |
   | HTTP | 80 | 0.0.0.0/0 |
   | HTTPS | 443 | 0.0.0.0/0 |

   80번은 인증서를 받을 때와 HTTPS로 넘겨줄 때만 씁니다. 3000번은 열지 않습니다.
5. **스토리지**: 기본값(8GB gp3)이면 충분합니다.

## 2. 탄력적 IP 연결

EC2 → **탄력적 IP → 탄력적 IP 주소 할당**을 누른 뒤, **작업 → 탄력적 IP 주소 연결**에서 방금 만든 인스턴스에 연결합니다.

인스턴스를 껐다 켜면 일반 공인 IP는 바뀝니다. 키움은 등록된 IP에서 온 요청만 받으므로 고정 IP가 필요합니다.

## 3. 키움에 서버 IP 등록

[키움 OpenAPI 포털](https://openapi.kiwoom.com)의 허용 IP 목록에 **탄력적 IP를 추가**합니다. 집 PC에서도 계속 쓰려면 기존 IP는 지우지 말고 함께 둡니다.

## 4. 접속 준비 (Windows)

Windows의 ssh는 키 파일을 다른 사용자가 읽을 수 있으면 거부합니다. 키 파일이 있는 폴더의 PowerShell에서 권한을 먼저 줄입니다.

```powershell
icacls stock-key.pem /inheritance:r /grant:r "$($env:USERNAME):R"
ssh -i stock-key.pem ubuntu@<탄력적IP>
```

## 5. Node.js와 Caddy 설치 (서버에서)

```bash
sudo apt update
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt install -y nodejs
node -v   # v24.x 확인
```

Caddy는 Ubuntu 기본 패키지가 오래된 버전(2.6)이라 Caddy 공식 저장소에서 설치합니다.

```bash
sudo apt install -y debian-keyring debian-archive-keyring apt-transport-https curl
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list
sudo chmod o+r /usr/share/keyrings/caddy-stable-archive-keyring.gpg /etc/apt/sources.list.d/caddy-stable.list
sudo apt update
sudo apt install -y caddy
caddy version   # v2.8 이상 확인
```

## 6. 파일 올리기 (PC에서)

프로젝트 폴더(`stock-manager`)에서 PowerShell로 실행합니다. `.env`는 올리지 않습니다.

```powershell
ssh -i stock-key.pem ubuntu@<탄력적IP> "mkdir -p ~/stock-manager"
scp -i stock-key.pem -r server.js llm.js chat.js websearch.js order.js market.js totp.js scripts package.json public deploy ubuntu@<탄력적IP>:~/stock-manager/
```

## 7. 서버에 `.env` 만들기

키는 채팅이나 메신저로 옮기지 말고 서버에서 직접 입력합니다.

```bash
cd ~/stock-manager
nano .env
```

```ini
KIWOOM_APP_KEY=발급받은_APP_KEY
KIWOOM_SECRET_KEY=발급받은_SECRET_KEY
KIWOOM_MODE=real
PORT=3000
DASHBOARD_USER=원하는_아이디
DASHBOARD_PASSWORD=12자_이상의_긴_비밀번호
TRUST_PROXY=1
```

저장한 뒤 다른 사용자가 읽지 못하게 권한을 줄입니다.

```bash
chmod 600 .env
```

긴 비밀번호가 필요하면 `openssl rand -base64 18`로 만들 수 있습니다.

## 8. 자동 실행 등록 (systemd)

```bash
sudo cp ~/stock-manager/deploy/stock-manager.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now stock-manager
sudo systemctl status stock-manager     # active (running) 확인
journalctl -u stock-manager -n 20       # "종목 목록 17,987개 준비됨" 같은 로그 확인
```

이렇게 등록하면 서버가 재부팅되거나 프로세스가 죽어도 자동으로 다시 켜집니다.

## 9. HTTPS 연결 (Caddy)

도메인이 있으면 DNS(Route 53 등)에서 A 레코드를 탄력적 IP로 연결합니다. 도메인이 없으면 `<탄력적IP를 대시로>.sslip.io`(예: `3-35-120-7.sslip.io`)를 그대로 쓸 수 있습니다.

```bash
sudo cp ~/stock-manager/deploy/Caddyfile /etc/caddy/Caddyfile
sudo nano /etc/caddy/Caddyfile     # your-domain.example 을 내 주소로 바꿈
sudo systemctl reload caddy
journalctl -u caddy -n 30          # certificate obtained 확인
```

브라우저에서 `https://내주소`를 열고, 7단계에서 정한 아이디와 비밀번호로 로그인합니다.

## 주문 기능을 켤 때 (선택)

`.env`에 아래를 추가하고 `sudo systemctl restart stock-manager`로 재시작합니다. 서비스 파일을 바꿨다면 먼저 `sudo cp ~/kiwoom-stock-manager/deploy/stock-manager.service /etc/systemd/system/ && sudo systemctl daemon-reload`를 실행합니다.

```ini
ORDER_ENABLED=1
ORDER_OTP_SECRET=...           # 아래 OTP 등록에서 만든 값
ORDER_PIN=6자리_이상_숫자       # 선택 (취소용)
ORDER_MAX_KRW=1000000
ORDER_DAILY_MAX_KRW=3000000
```

- **OTP 등록:** 서버에서 `cd ~/kiwoom-stock-manager && node scripts/otp-setup.js`를 실행해 나온 키를 OTP 앱에 등록하고 `.env`에 넣습니다. 그다음 `node scripts/otp-setup.js check`로 확인합니다. 키가 화면에 남지 않도록 끝나면 `clear`를 실행합니다.
- 주문 기록은 `/var/lib/stock-manager/orders.jsonl`에 남습니다(`sudo tail /var/lib/stock-manager/orders.jsonl`).
- 인터넷에 열린 서버이므로 `DASHBOARD_PASSWORD`는 길게, `ORDER_PIN`은 그것과 다르게 정하세요.

## 업데이트할 때

PC에서 파일을 다시 올린 뒤 서버에서 재시작합니다.

```powershell
scp -i stock-key.pem -r server.js llm.js chat.js websearch.js order.js market.js totp.js scripts package.json public ubuntu@<탄력적IP>:~/stock-manager/
ssh -i stock-key.pem ubuntu@<탄력적IP> "sudo systemctl restart stock-manager"
```

## 문제가 생기면

| 증상 | 확인할 것 |
|---|---|
| ssh가 `UNPROTECTED PRIVATE KEY FILE`로 거부됨 | 4단계의 `icacls` 명령으로 키 파일 권한 줄이기 |
| ssh 시간 초과 | 보안 그룹 22번 소스가 지금 내 IP인지 (집 IP가 바뀌면 다시 "내 IP"로 수정) |
| 웹 접속 시간 초과 | 보안 그룹에 80, 443이 열려 있는지 |
| `ERR_SSL_PROTOCOL_ERROR`, Caddy 로그에 `no solvers available` | 인증서 발급 실패. 보안 그룹에 80·443이 **0.0.0.0/0**으로 열려 있는지, 주소의 IP가 탄력적 IP와 같은지 |
| Caddy 로그에 `caddy_legacy_user_removed` | 오래된 Caddy(Ubuntu 기본 2.6)가 ZeroSSL로 넘어가다 실패한 것. Caddyfile 맨 위의 `cert_issuer acme` 블록을 넣거나, 5단계대로 공식 저장소의 Caddy로 다시 설치 |
| 화면은 뜨는데 "조회 실패" | 키움 포털에 탄력적 IP를 등록했는지 (`journalctl -u stock-manager`에서 키움 오류 메시지 확인) |
| 서버가 바로 꺼짐 | `journalctl -u stock-manager` 확인. `.env` 키 누락이나 비밀번호 12자 미만이면 이유가 로그에 나옴 |
| 429 "잠시 차단" | 비밀번호를 10번 틀림. 15분 기다리거나 `sudo systemctl restart stock-manager` |

## 다 쓰고 정리할 때

인스턴스를 종료(Terminate)한 뒤 **탄력적 IP도 릴리스**해야 요금이 더 나오지 않습니다. 인스턴스에 연결되지 않은 탄력적 IP에도 요금이 붙습니다.
