# Oracle Cloud 무료 플랜에 올리기

이 문서대로 하면 아래와 같은 구성이 됩니다.

```
브라우저 ──HTTPS(443)──> Caddy ──> node server.js (127.0.0.1:3000) ──> 키움 REST API
                         (인증서 자동)   (아이디/비밀번호 확인)
```

- 대시보드 서버(Node)는 서버 안쪽(127.0.0.1)에만 열고, 바깥에서는 Caddy를 거쳐 HTTPS로만 들어옵니다.
- 계좌 정보가 그대로 보이는 화면이라 `DASHBOARD_PASSWORD`로 접속 비밀번호를 겁니다. 로그인에 10번 틀리면 그 IP는 15분 동안 막힙니다.

## 1. 인스턴스 만들기

1. Oracle Cloud 콘솔에서 **Compute → Instances → Create instance**를 누릅니다.
2. 이미지는 **Ubuntu 24.04**(또는 22.04)를 고릅니다.
3. Shape는 Always Free 표시가 있는 것을 고릅니다. 둘 다 이 앱에 충분합니다.
   - `VM.Standard.E2.1.Micro` (1GB 메모리)
   - `VM.Standard.A1.Flex` (Ampere, 1 OCPU / 6GB 정도면 넉넉함)
4. SSH 키를 내려받아 둡니다(예: `ssh-key.key`).
5. 만든 뒤 **공인 IP를 예약 IP(Reserved public IP)로 바꿉니다.**
   - 키움은 등록된 IP에서 온 요청만 받습니다. IP가 바뀌면 조회가 막히므로 고정해 두는 것이 좋습니다.
   - 인스턴스 상세 → Attached VNICs → IPv4 Addresses → 편집에서 바꿀 수 있습니다.

> Oracle은 오랫동안 거의 쓰지 않는 Always Free 인스턴스를 회수할 수 있습니다. 걱정되면 계정을 Pay As You Go로 올려 두세요. 무료 한도 안에서 쓰면 요금은 나오지 않습니다.

## 2. 포트 열기 (두 군데)

**① VCN 보안 목록**
Networking → Virtual Cloud Networks → 내 VCN → Security Lists → Default에서 Ingress 규칙 두 개를 추가합니다.
- Source `0.0.0.0/0`, TCP, 포트 `80`
- Source `0.0.0.0/0`, TCP, 포트 `443`

80번은 인증서를 받을 때와 HTTPS로 넘겨줄 때만 씁니다. 3000번은 열지 않습니다.

**② 서버 안의 방화벽**
Oracle의 Ubuntu 이미지는 iptables가 22번 외에는 막고 있어서 따로 열어야 합니다. SSH로 접속한 뒤 실행합니다.

```bash
ssh -i ssh-key.key ubuntu@<공인IP>

sudo iptables -I INPUT -p tcp -m state --state NEW -m multiport --dports 80,443 -j ACCEPT
sudo netfilter-persistent save
```

## 3. 키움에 서버 IP 등록

[키움 OpenAPI 포털](https://openapi.kiwoom.com)의 허용 IP 목록에 **인스턴스의 공인 IP를 추가**합니다. 집 PC에서도 계속 쓰려면 기존 IP는 지우지 말고 함께 둡니다.

## 4. Node.js와 Caddy 설치

```bash
sudo apt update
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs caddy
node -v   # v22.x 확인
```

## 5. 파일 올리기

Windows PC의 프로젝트 폴더(`stock-manager`)에서 PowerShell로 실행합니다. `.env`와 `data` 폴더는 올리지 않습니다.

```powershell
ssh -i ssh-key.key ubuntu@<공인IP> "mkdir -p ~/stock-manager"
scp -i ssh-key.key -r server.js package.json public deploy ubuntu@<공인IP>:~/stock-manager/
```

## 6. 서버에 `.env` 만들기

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

다른 사용자가 읽지 못하게 권한을 줄입니다.

```bash
chmod 600 .env
```

긴 비밀번호가 필요하면 `openssl rand -base64 18`로 만들 수 있습니다.

## 7. 자동 실행 등록 (systemd)

```bash
sudo cp ~/stock-manager/deploy/stock-manager.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now stock-manager
sudo systemctl status stock-manager     # active (running) 확인
journalctl -u stock-manager -n 20       # "종목 목록 17,987개 준비됨" 같은 로그 확인
```

서버가 재부팅되거나 프로세스가 죽어도 자동으로 다시 켜집니다.

## 8. HTTPS 연결 (Caddy)

도메인이 있으면 DNS에서 A 레코드를 인스턴스 공인 IP로 연결합니다. 도메인이 없으면 `<공인IP를 대시로>.sslip.io`(예: `152-67-10-20.sslip.io`)를 그대로 쓸 수 있습니다.

```bash
sudo cp ~/stock-manager/deploy/Caddyfile /etc/caddy/Caddyfile
sudo nano /etc/caddy/Caddyfile     # your-domain.example 을 내 주소로 바꿈
sudo systemctl reload caddy
journalctl -u caddy -n 30          # certificate obtained 확인
```

브라우저에서 `https://내주소`를 열고, 6단계에서 정한 아이디와 비밀번호로 로그인합니다.

## 업데이트할 때

PC에서 파일을 다시 올린 뒤 서버에서 재시작합니다.

```powershell
scp -i ssh-key.key -r server.js package.json public ubuntu@<공인IP>:~/stock-manager/
ssh -i ssh-key.key ubuntu@<공인IP> "sudo systemctl restart stock-manager"
```

## 문제가 생기면

| 증상 | 확인할 것 |
|---|---|
| 접속이 안 됨 (시간 초과) | 2단계의 VCN 보안 목록과 iptables 두 곳을 모두 열었는지 |
| 인증서 오류, Caddy 로그에 실패 | 도메인이 공인 IP를 가리키는지, 80번 포트가 열려 있는지 |
| 화면은 뜨는데 "조회 실패" | 키움 포털에 서버 공인 IP를 등록했는지 (`journalctl -u stock-manager`에서 키움 오류 메시지 확인) |
| 서버가 바로 꺼짐 | `journalctl -u stock-manager`. `.env` 키 누락이나 비밀번호 12자 미만이면 이유가 로그에 나옴 |
| 429 "잠시 차단" | 비밀번호를 10번 틀림. 15분 기다리거나 `sudo systemctl restart stock-manager` |
