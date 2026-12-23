param(
    [string]$IPAddress,
    [ValidateRange(1, 65535)]
    [int]$Port = 8443,
    [string]$AccessToken,
    [ValidateRange(0, 10000)]
    [int]$RequestsToServe = 0
)

$ErrorActionPreference = "Stop"
$pagePath = Join-Path $PSScriptRoot "xr_camera_demo.html"
$certificatePath = Join-Path $PSScriptRoot "survival-lens-local-dev.cer"

if (-not (Test-Path -LiteralPath $pagePath -PathType Leaf)) {
    throw "Could not find $pagePath"
}

$addresses = @(
    [System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces() |
        Where-Object { $_.OperationalStatus -eq [System.Net.NetworkInformation.OperationalStatus]::Up } |
        ForEach-Object {
            $adapterName = $_.Name
            $_.GetIPProperties().UnicastAddresses |
                Where-Object {
                    $_.Address.AddressFamily -eq [System.Net.Sockets.AddressFamily]::InterNetwork -and
                    -not [System.Net.IPAddress]::IsLoopback($_.Address) -and
                    -not $_.Address.ToString().StartsWith("169.254.")
                } |
                ForEach-Object {
                    [pscustomobject]@{
                        Adapter = $adapterName
                        Address = $_.Address.ToString()
                    }
                }
        }
)

if (-not $IPAddress) {
    if ($addresses.Count -eq 0) {
        throw "No local IPv4 address was found. Connect this PC to the same Wi-Fi as the phone."
    }
    if ($addresses.Count -eq 1) {
        $IPAddress = $addresses[0].Address
        Write-Host "Using $IPAddress ($($addresses[0].Adapter))."
    } else {
        Write-Host "Choose the Wi-Fi/LAN address reachable from your phone:"
        for ($index = 0; $index -lt $addresses.Count; $index++) {
            Write-Host "[$($index + 1)] $($addresses[$index].Address)  $($addresses[$index].Adapter)"
        }
        $selection = 0
        if (-not [int]::TryParse((Read-Host "Number"), [ref]$selection) -or
            $selection -lt 1 -or $selection -gt $addresses.Count) {
            throw "Invalid network address selection."
        }
        $IPAddress = $addresses[$selection - 1].Address
    }
}

$parsedAddress = $null
if (-not [System.Net.IPAddress]::TryParse($IPAddress, [ref]$parsedAddress) -or
    $parsedAddress.AddressFamily -ne [System.Net.Sockets.AddressFamily]::InterNetwork) {
    throw "IPAddress must be an IPv4 address."
}

if (-not $AccessToken) {
    $randomBytes = New-Object byte[] 24
    $randomGenerator = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try {
        $randomGenerator.GetBytes($randomBytes)
    } finally {
        $randomGenerator.Dispose()
    }
    $AccessToken = [System.BitConverter]::ToString($randomBytes).Replace("-", "").ToLowerInvariant()
}
if ($AccessToken -notmatch '^[a-zA-Z0-9-]{16,128}$') {
    throw "AccessToken must contain 16-128 letters, numbers, or hyphens."
}

$subject = "CN=Survival Lens Local HTTPS $IPAddress"
$certificate = Get-ChildItem "Cert:\CurrentUser\My" |
    Where-Object {
        $_.Subject -eq $subject -and
        $_.HasPrivateKey -and
        $_.NotAfter -gt (Get-Date).AddDays(30)
    } |
    Sort-Object NotAfter -Descending |
    Select-Object -First 1

if (-not $certificate) {
    $certificate = New-SelfSignedCertificate `
        -Subject $subject `
        -CertStoreLocation "Cert:\CurrentUser\My" `
        -KeyAlgorithm RSA `
        -KeyLength 2048 `
        -KeyExportPolicy Exportable `
        -KeyUsage DigitalSignature,KeyEncipherment,CertSign,CRLSign `
        -NotAfter (Get-Date).AddYears(2) `
        -TextExtension @(
            "2.5.29.17={text}IPAddress=$IPAddress",
            "2.5.29.19={critical}{text}CA=TRUE",
            "2.5.29.37={text}1.3.6.1.5.5.7.3.1"
        )
}

Export-Certificate -Cert $certificate -FilePath $certificatePath -Force | Out-Null
$listener = [System.Net.Sockets.TcpListener]::new($parsedAddress, $Port)
$requestCount = 0

try {
    $listener.Start()
    Write-Host ""
    Write-Host "Private-network HTTPS server is running."
    Write-Host "Private link: https://${IPAddress}:$Port/$AccessToken/"
    Write-Host "Certificate for phone trust: $certificatePath"
    Write-Host "Certificate SHA-1 thumbprint: $($certificate.Thumbprint)"
    Write-Host "The server binds only to $IPAddress. Press Ctrl+C to stop."
    Write-Host "Anyone with the link on the same Wi-Fi can open it; keep the link private."
    Write-Host "Windows Firewall or Wi-Fi client isolation may block the connection."
    Write-Host ""

    while ($RequestsToServe -eq 0 -or $requestCount -lt $RequestsToServe) {
        $client = $listener.AcceptTcpClient()
        $secureStream = $null
        $reader = $null
        try {
            $secureStream = [System.Net.Security.SslStream]::new($client.GetStream(), $false)
            $secureStream.AuthenticateAsServer(
                $certificate,
                $false,
                [System.Security.Authentication.SslProtocols]::Tls12,
                $false
            )
            $reader = [System.IO.StreamReader]::new(
                $secureStream,
                [System.Text.Encoding]::ASCII,
                $false,
                1024,
                $true
            )
            $requestLine = $reader.ReadLine()
            while ($null -ne ($headerLine = $reader.ReadLine()) -and $headerLine.Length -gt 0) {}

            $requestPath = ""
            if ($requestLine) {
                $requestParts = $requestLine.Split(" ")
                if ($requestParts.Length -ge 2) {
                    $requestPath = $requestParts[1].Split("?")[0]
                }
            }

            if ($requestPath -eq "/$AccessToken/" -or
                $requestPath -eq "/$AccessToken/xr_camera_demo.html") {
                $body = [System.IO.File]::ReadAllBytes($pagePath)
                $status = "200 OK"
                $contentType = "text/html; charset=utf-8"
            } else {
                $body = [System.Text.Encoding]::UTF8.GetBytes("Not found")
                $status = "404 Not Found"
                $contentType = "text/plain; charset=utf-8"
            }

            $headers = "HTTP/1.1 $status`r`n" +
                "Content-Type: $contentType`r`n" +
                "Content-Length: $($body.Length)`r`n" +
                "Cache-Control: no-store`r`n" +
                "Permissions-Policy: camera=(self), geolocation=(self)`r`n" +
                "X-Content-Type-Options: nosniff`r`n" +
                "Referrer-Policy: no-referrer`r`n" +
                "Connection: close`r`n`r`n"
            $headerBytes = [System.Text.Encoding]::ASCII.GetBytes($headers)
            $secureStream.Write($headerBytes, 0, $headerBytes.Length)
            $secureStream.Write($body, 0, $body.Length)
            $secureStream.Flush()
        } catch {
            Write-Warning "HTTPS request failed: $($_.Exception.Message)"
        } finally {
            if ($reader) { $reader.Dispose() }
            if ($secureStream) { $secureStream.Dispose() }
            $client.Dispose()
        }
        $requestCount++
    }
} finally {
    $listener.Stop()
}
