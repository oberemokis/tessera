# Windows PowerShell 5.1, .NET Framework 4.8. No credentials in the control channel.
param([string] $Name, [int] $Port, [int] $ParentId)
$ErrorActionPreference = 'Stop'

function New-OwnerPipe {
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $network = [Security.Principal.SecurityIdentifier]::new('S-1-5-2')
    $acl = [IO.Pipes.PipeSecurity]::new()
    $acl.SetAccessRuleProtection($true, $false)
    $acl.SetOwner($sid)
    $acl.AddAccessRule([IO.Pipes.PipeAccessRule]::new($network, 'FullControl', 'Deny'))
    $acl.AddAccessRule([IO.Pipes.PipeAccessRule]::new($sid, 'FullControl', 'Allow'))

    # One instance sets FILE_FLAG_FIRST_PIPE_INSTANCE. Apply the ACL at creation.
    return [IO.Pipes.NamedPipeServerStream]::new(
        $Name, 'InOut', 1, 'Byte', 'Asynchronous', 16384, 16384, $acl
    )
}

function Watch-Control {
    return $inputStream.ReadAsync([byte[]]::new(1), 0, 1)
}

function Wait-ForDrain {
    # Never block the control loop in FlushFileBuffers on an unread response.
    $flush = [Delegate]::CreateDelegate([Action], $pipe, 'WaitForPipeDrain')
    $drain = [Threading.Tasks.Task]::Run($flush)
    $tasks = [Threading.Tasks.Task[]] @($drain, $control)
    $null = [Threading.Tasks.Task]::WaitAny($tasks, 2000)

    return $drain
}

function Stop-Copy([Threading.Tasks.Task[]] $pending) {
    $pipe.Disconnect()

    # Do not let an outstanding operation consume the next client's bytes.
    try {
        if (-not [Threading.Tasks.Task]::WaitAll($pending, 2000)) { throw 'Pipe still busy' }
    } catch [AggregateException] {
        # Disconnecting can fault both copy tasks and a pending drain.
    }
}

function Copy-Request([Net.Sockets.TcpClient] $client) {
    $stream = $client.GetStream()
    $upload = $pipe.CopyToAsync($stream)
    $download = $stream.CopyToAsync($pipe)

    $tasks = [Threading.Tasks.Task[]] @($upload, $download, $control)
    $first = [Threading.Tasks.Task]::WaitAny($tasks)
    $pending = @($upload, $download)

    if ($first -eq 1 -and $pipe.IsConnected -and -not $control.IsCompleted) {
        $pending += Wait-ForDrain
    }

    $client.Dispose()
    Stop-Copy $pending
}

function Connect-LocalServer {
    $client = [Net.Sockets.TcpClient]::new()
    try {
        $client.Connect([Net.IPAddress]::Loopback, $Port)

        # Never forward a credential to a port rebound after parent death.
        if ($parent.HasExited) { throw 'Parent exited' }

        Copy-Request $client
    } finally {
        $client.Dispose()
    }
}

$parent = [Diagnostics.Process]::GetProcessById($ParentId)
$null = $parent.Handle
$inputStream = [Console]::OpenStandardInput()
$control = Watch-Control
$pipe = New-OwnerPipe

try {
    $connected = $pipe.WaitForConnectionAsync()
    [Console]::WriteLine('ready')

    while ($true) {
        $tasks = [Threading.Tasks.Task[]] @($connected, $control)
        $null = [Threading.Tasks.Task]::WaitAny($tasks)

        if ($control.IsCompleted) {
            if ($control.GetAwaiter().GetResult() -eq 0) { break }

            if ($connected.IsCompleted) {
                $connected.GetAwaiter().GetResult()
                $pipe.Disconnect()
                $connected = $pipe.WaitForConnectionAsync()
            }

            $control = Watch-Control
            [Console]::WriteLine('ready')
            continue
        }

        $connected.GetAwaiter().GetResult()
        Connect-LocalServer
        $connected = $pipe.WaitForConnectionAsync()
    }
} finally {
    $pipe.Dispose()
}
