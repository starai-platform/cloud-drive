param(
    [Parameter(Mandatory = $true)][string]$ToolsDirectory
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$toolsRoot = [IO.Path]::GetFullPath($ToolsDirectory)
$archive = Join-Path $toolsRoot 'nginx-1.30.9.zip'
$expectedHash = 'DB2ABD0F1A9FCEE92A07ECAEB929A721FE40EFE1171EA8CECB3317297791559A'
New-Item -ItemType Directory -Path $toolsRoot -Force | Out-Null

if (!(Test-Path -LiteralPath $archive) -or (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $expectedHash) {
    $partial = Join-Path $toolsRoot 'nginx-1.30.9.zip.download'
    Invoke-WebRequest -UseBasicParsing -Uri 'https://nginx.org/download/nginx-1.30.9.zip' -OutFile $partial
    if ((Get-FileHash -LiteralPath $partial -Algorithm SHA256).Hash -ne $expectedHash) {
        throw 'Nginx archive checksum mismatch; the downloaded file will not be executed.'
    }
    Move-Item -LiteralPath $partial -Destination $archive -Force
}

Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [IO.Compression.ZipFile]::OpenRead($archive)
try {
    foreach ($entry in $zip.Entries) {
        $entryName = $entry.FullName.Replace('\', '/')
        $target = [IO.Path]::GetFullPath((Join-Path $toolsRoot $entryName))
        if (!$entryName.StartsWith('nginx-1.30.9/') -or !$target.StartsWith($toolsRoot + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
            throw 'Nginx archive contains an unexpected entry.'
        }
    }
} finally { $zip.Dispose() }
Expand-Archive -LiteralPath $archive -DestinationPath $toolsRoot -Force
