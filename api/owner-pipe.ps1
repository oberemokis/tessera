# Windows PowerShell 5.1, .NET Framework 4.8. No credentials in the control channel.
param([string] $Name, [int] $Port, [int] $ParentId)
$ErrorActionPreference = 'Stop'

# Deny remote callers before granting the current Windows identity full control.
function New-OwnerSecurity {
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $network = [Security.Principal.SecurityIdentifier]::new('S-1-5-2')
    $acl = [IO.Pipes.PipeSecurity]::new()
    $acl.SetAccessRuleProtection($true, $false)
    $acl.SetOwner($sid)
    $acl.AddAccessRule([IO.Pipes.PipeAccessRule]::new($network, 'FullControl', 'Deny'))
    $acl.AddAccessRule([IO.Pipes.PipeAccessRule]::new($sid, 'FullControl', 'Allow'))

    return $acl
}

# One local client at a time shares the authenticated loopback listener.
function New-OwnerPipe {
    $acl = New-OwnerSecurity

    # One instance sets FILE_FLAG_FIRST_PIPE_INSTANCE. Apply the ACL at creation.
    return [IO.Pipes.NamedPipeServerStream]::new(
        $Name, 'InOut', 1, 'Byte', 'Asynchronous', 16384, 16384, $acl
    )
}

# Parent input signals rotation; an end of stream signals shutdown.
function Watch-Control {
    return $inputStream.ReadAsync([byte[]]::new(1), 0, 1)
}

# Bound response delivery even if the client stopped reading.
function Wait-ForDrain {
    # Never block the control loop in FlushFileBuffers on an unread response.
    $flush = [Delegate]::CreateDelegate([Action], $pipe, 'WaitForPipeDrain')
    $drain = [Threading.Tasks.Task]::Run($flush)
    $tasks = [Threading.Tasks.Task[]] @($drain, $control)
    $null = [Threading.Tasks.Task]::WaitAny($tasks, 2000)

    return $drain
}

# A write cut off by the disconnect marks the stream broken once it settles. .NET then
# refuses the next client, although the pipe itself is disconnected and ready for one.
function Restore-Disconnected {
    # Only the base class can set the state. A second disconnect would fail in Windows.
    $state = [IO.Pipes.PipeStream].GetProperty('IsConnected')
    $state.SetValue($pipe, $false)
}

# Settle all previous operations before accepting another connection.
function Stop-Copy([Threading.Tasks.Task[]] $pending) {
    # The client sees EPIPE even after a whole response. Closing the handle would signal
    # an end of stream but release the only instance, and with it the endpoint's name.
    $pipe.Disconnect()

    # Do not let an outstanding operation consume the next client's bytes.
    try {
        if (-not [Threading.Tasks.Task]::WaitAll($pending, 2000)) {
            throw 'Pipe still busy'
        }
    } catch [AggregateException] {
        # Disconnecting can fault both copy tasks and a pending drain.
    }

    Restore-Disconnected
}

# Only a completed download to a live client warrants a drain.
function Test-DrainRequired([int] $first) {
    return $first -eq 1 -and $pipe.IsConnected -and -not $control.IsCompleted
}

# Forward in both directions until one side ends or control interrupts the exchange.
function Copy-Request([Net.Sockets.TcpClient] $client) {
    $stream = $client.GetStream()
    $upload = $pipe.CopyToAsync($stream)
    $download = $stream.CopyToAsync($pipe)

    $tasks = [Threading.Tasks.Task[]] @($upload, $download, $control)
    $first = [Threading.Tasks.Task]::WaitAny($tasks)
    $pending = @($upload, $download)

    if (Test-DrainRequired $first) {
        $pending += Wait-ForDrain
    }

    $client.Dispose()
    Stop-Copy $pending
}

# Open a fresh loopback connection for the accepted pipe client.
function Connect-LocalServer {
    $client = [Net.Sockets.TcpClient]::new()
    try {
        $client.Connect([Net.IPAddress]::Loopback, $Port)

        # Never forward a credential to a port rebound after parent death.
        if ($parent.HasExited) {
            throw 'Parent exited'
        }

        Copy-Request $client
    } finally {
        $client.Dispose()
    }
}

# Retire an accepted connection before confirming a credential rotation.
function Reset-OwnerConnection([Threading.Tasks.Task] $connection) {
    if (-not $connection.IsCompleted) {
        return $connection
    }

    $connection.GetAwaiter().GetResult()
    $pipe.Disconnect()

    return $pipe.WaitForConnectionAsync()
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
            if ($control.GetAwaiter().GetResult() -eq 0) {
                break
            }

            $connected = Reset-OwnerConnection $connected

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
