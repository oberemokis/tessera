# Inspect a live owner pipe from another process. Windows PowerShell 5.1, tests only.
param([string] $Name)
$ErrorActionPreference = 'Stop'

$sidType = [Security.Principal.SecurityIdentifier]

# Connect to the live pipe as a local client and leave closing it to the caller.
function Open-Client {
    $client = [IO.Pipes.NamedPipeClientStream]::new('.', $Name, [IO.Pipes.PipeDirection]::InOut)
    $client.Connect(5000)

    return $client
}

# Report only the error type. Its message can contain local paths.
function Get-Outcome([scriptblock] $attempt) {
    try {
        (& $attempt).Dispose()

        return 'accepted'
    } catch {
        return $_.Exception.GetBaseException().GetType().Name
    }
}

# Read the owner and every access rule from the pipe itself, not from the script that created it.
function Get-PipeAccess {
    $client = Open-Client
    try {
        $acl = $client.GetAccessControl()
    } finally {
        $client.Dispose()
    }

    $rules = foreach ($rule in $acl.GetAccessRules($true, $true, $sidType)) {
        "$($rule.AccessControlType) $($rule.IdentityReference) $($rule.PipeAccessRights)"
    }

    return @{
        owner = $acl.GetOwner($sidType).Value
        rules = @($rules)
    }
}

# Claim the name as its first instance, then ask to add one more instance to it.
function Get-ListenerOutcomes([string] $candidate) {
    foreach ($instances in 1, [IO.Pipes.NamedPipeServerStream]::MaxAllowedServerInstances) {
        Get-Outcome { [IO.Pipes.NamedPipeServerStream]::new($candidate, 'InOut', $instances) }
    }
}

# Sign in again as the current user and open the pipe under that logon.
function Open-ClientAs([int] $kind) {
    $token = [IntPtr]::Zero
    $password = $env:TESSERA_TEST_OWNER_PASSWORD

    if (-not [Tessera.Logon]::LogonUserW($env:USERNAME, '.', $password, $kind, 0, [ref] $token)) {
        throw 'Logon failed'
    }

    $context = [Security.Principal.WindowsIdentity]::Impersonate($token)
    try {
        return Open-Client
    } finally {
        $context.Undo()
    }
}

# Both logons share one user SID. Only the network logon also carries the denied group.
function Get-LogonOutcomes {
    Add-Type -Namespace Tessera -Name Logon -MemberDefinition @'
[DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
public static extern bool LogonUserW(
    string user, string domain, string password, int kind, int provider, out IntPtr token);
'@

    return @{
        interactive = Get-Outcome { Open-ClientAs 2 }
        network = Get-Outcome { Open-ClientAs 3 }
    }
}

$report = Get-PipeAccess
$report.user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$report.live = @(Get-ListenerOutcomes $Name)
$report.free = @(Get-ListenerOutcomes "tessera-$([guid]::NewGuid())")

if ($env:TESSERA_TEST_OWNER_PASSWORD) {
    $report.logons = Get-LogonOutcomes
}

[Console]::WriteLine(($report | ConvertTo-Json -Compress))
