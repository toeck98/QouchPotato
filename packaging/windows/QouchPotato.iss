; QouchPotato - Windows installer (Inno Setup 6.7.1)
;
; One installer, two modes (Inno Setup "dual mode"):
;   * system mode (IsAdminInstallMode, /ALLUSERS or "Install for all users"):
;       {autopf} = Program Files, data in %ProgramData%\QouchPotato (restrictive ACLs),
;       QouchPotatoBroker Windows service, LAN firewall rule (private/domain), scheduled tasks
;       \QouchPotato\Daemon (any interactive user, NOT elevated) and \QouchPotato\Updater
;   * user mode (default, /CURRENTUSER): {autopf} = %LOCALAPPDATA%\Programs, data in %LOCALAPPDATA%\QouchPotato,
;       no admin rights, no service, no firewall change; per-user task \QouchPotato\Daemon (best effort)
;
; Build with packaging\windows\build-installer.ps1 (sets the QP_* environment variables below).
;
; Command line (in addition to the standard Inno Setup switches):
;   /DATADIR=<absolute path>  data directory (default: see above; upgrades keep the previous one)
;   /PURGEDATA                (uninstaller only) also delete the data directory - never done by default
;
; No process-tree kill is used: running daemons are ended through the Task Scheduler (qp-tasks.ps1 -Action Stop)
; and the broker through the Service Control Manager.

#define AppName "QouchPotato"
#define AppPublisher "QouchPotato contributors"
#define AppURL "https://github.com/toeck98/QouchPotato"
#define AppVersion GetEnv("QP_APP_VERSION")
#define VersionNumeric GetEnv("QP_VERSION_NUMERIC")
#define Arch GetEnv("QP_ARCH")
#define SourceDir GetEnv("QP_SOURCE_DIR")
#define OutputDir GetEnv("QP_OUTPUT_DIR")

#if AppVersion == ""
  #error QP_APP_VERSION is not set - build with packaging\windows\build-installer.ps1
#endif
#if VersionNumeric == ""
  #error QP_VERSION_NUMERIC is not set - build with packaging\windows\build-installer.ps1
#endif
#if SourceDir == ""
  #error QP_SOURCE_DIR is not set - run packaging\windows\publish.ps1 first
#endif
#if OutputDir == ""
  #error QP_OUTPUT_DIR is not set - build with packaging\windows\build-installer.ps1
#endif
#if Arch == ""
  #define Arch "x64"
#endif

[Setup]
AppId={{B0FDAF43-5E4B-4527-A7AE-1A84C483EBD1}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher={#AppPublisher}
AppPublisherURL={#AppURL}
AppSupportURL={#AppURL}/issues
AppUpdatesURL={#AppURL}/releases
VersionInfoVersion={#VersionNumeric}
VersionInfoProductVersion={#VersionNumeric}
VersionInfoProductTextVersion={#AppVersion}
VersionInfoTextVersion={#AppVersion}
VersionInfoDescription={#AppName} Setup
VersionInfoCompany={#AppPublisher}
VersionInfoProductName={#AppName}
DefaultDirName={autopf}\QouchPotato
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=commandline dialog
; Upgrades (incl. unattended self-updates by qp-updater) keep the install mode and the app directory of the
; previous installation; qp-updater additionally passes /ALLUSERS or /CURRENTUSER, /DIR= and /DATADIR= from
; the existing install.json, so a system install is never turned into a per-user one.
UsePreviousPrivileges=yes
UsePreviousAppDir=yes
UsedUserAreasWarning=no
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.17763
; Setup must not close anything: the update screen (qp-splash --update) stays up during a self-update. It runs from
; a copy below %LOCALAPPDATA%, so it does not hold {app}\bin\qp-splash.exe open either.
CloseApplications=no
RestartApplications=no
SetupLogging=yes
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
LicenseFile={#SourceDir}\LICENSE
OutputDir={#OutputDir}
OutputBaseFilename=QouchPotato-Setup-{#AppVersion}-{#Arch}
UninstallDisplayName={#AppName}
SetupIconFile=qouchpotato.ico
UninstallDisplayIcon={app}\qouchpotato.ico

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"
Name: "german"; MessagesFile: "compiler:Languages\German.isl"

[CustomMessages]
english.StartMenuIcon=Create a Start menu shortcut
german.StartMenuIcon=Startmenü-Verknüpfung erstellen
english.StartDaemon=Start the QouchPotato daemon now
german.StartDaemon=QouchPotato-Daemon jetzt starten
english.InvalidDataDir=/DATADIR must be an absolute path (got "%1").
german.InvalidDataDir=/DATADIR muss ein absoluter Pfad sein (angegeben: "%1").
english.TaskWarning=The QouchPotato autostart task could not be registered (exit code %1).%n%nThe daemon can still be started manually: "%2".
german.TaskWarning=Die Autostart-Aufgabe von QouchPotato konnte nicht registriert werden (Exit-Code %1).%n%nDer Daemon kann weiterhin manuell gestartet werden: "%2".
english.ServiceWarning=The QouchPotatoBroker service could not be set up (%1). Privileged features (VPN tunnel service, power actions) stay unavailable. See the setup log for details.
german.ServiceWarning=Der Dienst QouchPotatoBroker konnte nicht eingerichtet werden (%1). Privilegierte Funktionen (VPN-Tunneldienst, Energieaktionen) bleiben nicht verfügbar. Details stehen im Setup-Protokoll.
english.DataKept=Your QouchPotato data was kept in "%1". Run the uninstaller with /PURGEDATA to delete it as well.
german.DataKept=Ihre QouchPotato-Daten wurden in "%1" beibehalten. Mit /PURGEDATA löscht die Deinstallation sie ebenfalls.
english.SystemInstallExists=QouchPotato is installed for all users on this computer. An unattended per-user installation was refused; run the installer with /ALLUSERS to update it.
german.SystemInstallExists=QouchPotato ist auf diesem Computer für alle Benutzer installiert. Eine unbeaufsichtigte Installation nur für den aktuellen Benutzer wurde abgelehnt; zum Aktualisieren den Installer mit /ALLUSERS ausführen.

[Tasks]
; Setup remembers the choice for upgrades (incl. silent self-updates); installs from before get the defaults.
Name: "startmenu"; Description: "{cm:StartMenuIcon}"; GroupDescription: "{cm:AdditionalIcons}"
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked

[InstallDelete]
; Clean upgrades: no stale modules / bundles from an older version.
Type: filesandordirs; Name: "{app}\node_modules"
Type: filesandordirs; Name: "{app}\packages"

[Files]
Source: "{#SourceDir}\node.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#SourceDir}\bin\qp-winhelper.exe"; DestDir: "{app}\bin"; Flags: ignoreversion
Source: "{#SourceDir}\bin\qp-broker.exe"; DestDir: "{app}\bin"; Flags: ignoreversion
Source: "{#SourceDir}\bin\qp-updater.exe"; DestDir: "{app}\bin"; Flags: ignoreversion
Source: "{#SourceDir}\bin\qp-splash.exe"; DestDir: "{app}\bin"; Flags: ignoreversion
Source: "{#SourceDir}\packages\*"; DestDir: "{app}\packages"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#SourceDir}\node_modules\*"; DestDir: "{app}\node_modules"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#SourceDir}\config\*"; DestDir: "{app}\config"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#SourceDir}\deploy\*"; DestDir: "{app}\deploy"; Flags: ignoreversion recursesubdirs createallsubdirs skipifsourcedoesntexist
Source: "{#SourceDir}\scripts\qp-tasks.ps1"; DestDir: "{app}\scripts"; Flags: ignoreversion
Source: "{#SourceDir}\LICENSE"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#SourceDir}\THIRD_PARTY_NOTICES.md"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#SourceDir}\README.md"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#SourceDir}\CHANGELOG.md"; DestDir: "{app}"; Flags: ignoreversion skipifsourcedoesntexist

Source: "qouchpotato.ico"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
; qp-splash shows the launch screen at once and runs "node.exe main.js open" without a console window: it starts
; the daemon if needed and brings the launcher to the front. {auto...} = all users with /ALLUSERS, the current user
; with /CURRENTUSER.
Name: "{autoprograms}\{#AppName}"; Filename: "{app}\bin\qp-splash.exe"; WorkingDir: "{app}"; IconFilename: "{app}\qouchpotato.ico"; Tasks: startmenu
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\bin\qp-splash.exe"; WorkingDir: "{app}"; IconFilename: "{app}\qouchpotato.ico"; Tasks: desktopicon

[UninstallDelete]
Type: files; Name: "{app}\install.json"
Type: dirifempty; Name: "{app}"

[Run]
Filename: "{sys}\schtasks.exe"; Parameters: "/Run /TN ""\QouchPotato\Daemon"""; Description: "{cm:StartDaemon}"; Flags: postinstall skipifsilent runhidden nowait; Check: DaemonTaskRegistered

[Code]
const
  BrokerService = 'QouchPotatoBroker';
  FirewallRule = 'QouchPotato Daemon (TCP 8080)';
  DiscoveryRule = 'QouchPotato mDNS (UDP 5353)';
  DaemonPort = '8080';
  StateKey = 'Software\QouchPotato';
  { Well-known SIDs (language independent). }
  SidSystem = '*S-1-5-18';
  SidAdmins = '*S-1-5-32-544';
  SidUsers = '*S-1-5-32-545';
  SidInteractive = '*S-1-5-4';
  ErrorServiceDoesNotExist = 1060;
  ErrorServiceAlreadyRunning = 1056;

type
  TQpSystemTime = record
    wYear: Word;
    wMonth: Word;
    wDayOfWeek: Word;
    wDay: Word;
    wHour: Word;
    wMinute: Word;
    wSecond: Word;
    wMilliseconds: Word;
  end;

var
  DataDirCache: String;
  TaskRegistered: Boolean;
  { True once the installation step started, i.e. the app directory constant is final and may be expanded. }
  AppDirKnown: Boolean;

procedure GetSystemTime(var lpSystemTime: TQpSystemTime);
  external 'GetSystemTime@kernel32.dll stdcall';

{ ---------------------------------------------------------------------------------------------------------------- }
{ Helpers                                                                                                          }
{ ---------------------------------------------------------------------------------------------------------------- }

function StateRoot(): Integer;
begin
  if IsAdminInstallMode then
    Result := HKEY_LOCAL_MACHINE
  else
    Result := HKEY_CURRENT_USER;
end;

function ModeName(): String;
begin
  if IsAdminInstallMode then
    Result := 'system'
  else
    Result := 'user';
end;

function HasSwitch(Name: String): Boolean;
var
  I: Integer;
begin
  Result := False;
  for I := 1 to ParamCount do
    if CompareText(ParamStr(I), '/' + Name) = 0 then
    begin
      Result := True;
      Exit;
    end;
end;

function IsAbsolutePath(P: String): Boolean;
begin
  Result := ((Length(P) >= 3) and (Copy(P, 2, 2) = ':\')) or (Copy(P, 1, 2) = '\\');
end;

{ Runs a program hidden and waits (argument string built from fixed parts and installer paths only). }
function RunHidden(FileName, Params: String; var Code: Integer): Boolean;
begin
  Log('Exec: ' + FileName + ' ' + Params);
  Result := Exec(FileName, Params, '', SW_HIDE, ewWaitUntilTerminated, Code);
  if Result then
    Log(Format('  exit code %d', [Code]))
  else
    Log(Format('  could not start (error %d): %s', [Code, SysErrorMessage(Code)]));
end;

function SysExe(Name: String): String;
begin
  Result := ExpandConstant('{sys}\') + Name;
end;

function DefaultDataDir(): String;
begin
  if IsAdminInstallMode then
    Result := ExpandConstant('{commonappdata}\QouchPotato')
  else
    Result := ExpandConstant('{localappdata}\QouchPotato');
end;

{ data_dir of an install.json left in the app directory by the previous installation (ASCII, \\ \" and \uXXXX
  escapes as written by WriteInstallJson). Returns '' if there is none or the value is not an absolute path. }
function PreviousInstallJsonDataDir(): String;
var
  Raw: AnsiString;
  S, Key: String;
  P, I, Code: Integer;
  C: Char;
begin
  Result := '';
  if not LoadStringFromFile(ExpandConstant('{app}\install.json'), Raw) then
    Exit;
  S := String(Raw);
  Key := '"data_dir": "';
  P := Pos(Key, S);
  if P = 0 then
    Exit;
  I := P + Length(Key);
  while I <= Length(S) do
  begin
    C := S[I];
    if C = '"' then
    begin
      if not IsAbsolutePath(Result) then
        Result := '';
      Exit;
    end;
    if C = '\' then
    begin
      if I + 1 > Length(S) then
        Break;
      C := S[I + 1];
      if C = 'u' then
      begin
        if I + 5 > Length(S) then
          Break;
        Code := StrToIntDef('$' + Copy(S, I + 2, 4), -1);
        { Only Latin-1 is decoded here; other paths come from the registry or /DATADIR= (qp-updater passes it). }
        if (Code < 32) or (Code > 255) then
          Break;
        Result := Result + Chr(Code);
        I := I + 6;
      end
      else
      begin
        Result := Result + C;
        I := I + 2;
      end;
    end
    else
    begin
      Result := Result + C;
      I := I + 1;
    end;
  end;
  { Unterminated or malformed value. }
  Result := '';
end;

{ /DATADIR= > data dir of the previous install (registry) > data_dir of the previous install.json > mode default. }
function GetDataDir(): String;
var
  Previous: String;
begin
  if DataDirCache = '' then
  begin
    DataDirCache := ExpandConstant('{param:DATADIR|}');
    if DataDirCache = '' then
      if RegQueryStringValue(StateRoot(), StateKey, 'DataDir', Previous) and IsAbsolutePath(Previous) then
        DataDirCache := Previous;
    if (DataDirCache = '') and AppDirKnown then
    begin
      DataDirCache := PreviousInstallJsonDataDir();
      if DataDirCache <> '' then
        Log('Data directory taken from the previous install.json: ' + DataDirCache);
    end;
    if DataDirCache = '' then
      DataDirCache := DefaultDataDir();
    DataDirCache := RemoveBackslashUnlessRoot(DataDirCache);
  end;
  Result := DataDirCache;
end;

function HexDigit(N: Integer): String;
begin
  Result := Copy('0123456789abcdef', N + 1, 1);
end;

{ JSON string escaping; everything outside printable ASCII becomes \uXXXX, so the file is plain ASCII (= UTF-8). }
function JsonEscape(S: String): String;
var
  I, C: Integer;
begin
  Result := '';
  for I := 1 to Length(S) do
  begin
    C := Ord(S[I]);
    if C = 34 then
      Result := Result + '\"'
    else if C = 92 then
      Result := Result + '\\'
    else if (C < 32) or (C > 126) then
      Result := Result + '\u' + HexDigit((C shr 12) and 15) + HexDigit((C shr 8) and 15) +
        HexDigit((C shr 4) and 15) + HexDigit(C and 15)
    else
      Result := Result + S[I];
  end;
end;

function Pad(N, Width: Integer): String;
begin
  Result := IntToStr(N);
  while Length(Result) < Width do
    Result := '0' + Result;
end;

{ ISO 8601 UTC timestamp, e.g. 2026-12-23T20:41:00Z }
function UtcNowIso(): String;
var
  T: TQpSystemTime;
begin
  GetSystemTime(T);
  Result := Pad(T.wYear, 4) + '-' + Pad(T.wMonth, 2) + '-' + Pad(T.wDay, 2) + 'T' +
    Pad(T.wHour, 2) + ':' + Pad(T.wMinute, 2) + ':' + Pad(T.wSecond, 2) + 'Z';
end;

function TasksScript(): String;
begin
  Result := ExpandConstant('{app}\scripts\qp-tasks.ps1');
end;

{ Runs scripts\qp-tasks.ps1 with Windows PowerShell 5.1 (always present on Windows 10/11). }
function RunTasksScript(Action, Extra: String; var Code: Integer): Boolean;
begin
  Result := False;
  Code := -1;
  if not FileExists(TasksScript()) then
  begin
    Log('Task script not found: ' + TasksScript());
    Exit;
  end;
  Result := RunHidden(SysExe('WindowsPowerShell\v1.0\powershell.exe'),
    '-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + TasksScript() + '" -Action ' + Action +
    ' -Mode ' + ModeName() + Extra, Code) and (Code = 0);
end;

function Icacls(Dir, Args: String): Boolean;
var
  Code: Integer;
begin
  Result := RunHidden(SysExe('icacls.exe'), '"' + Dir + '" ' + Args, Code) and (Code = 0);
  if not Result then
    Log('WARNING: icacls failed for ' + Dir);
end;

function DaemonTaskRegistered(): Boolean;
begin
  Result := TaskRegistered;
end;

{ ---------------------------------------------------------------------------------------------------------------- }
{ Install steps                                                                                                    }
{ ---------------------------------------------------------------------------------------------------------------- }

procedure CreateDataDirs();
var
  Root: String;
begin
  Root := GetDataDir();
  ForceDirectories(Root + '\config');
  ForceDirectories(Root + '\state');
  ForceDirectories(Root + '\secrets');
  ForceDirectories(Root + '\cache\images');
  ForceDirectories(Root + '\cache\steam');
  ForceDirectories(Root + '\cache\immich');
  ForceDirectories(Root + '\cache\trailers');
  ForceDirectories(Root + '\cache\yt-dlp');
  ForceDirectories(Root + '\tools');
  ForceDirectories(Root + '\logs');
  ForceDirectories(Root + '\updates\last-good');
  ForceDirectories(Root + '\vpn');
  if not DirExists(Root + '\secrets') then
    RaiseException('Cannot create the data directory ' + Root);
end;

{ System mode: the daemon runs as the interactive (non-elevated) user, the broker/updater as SYSTEM/admin. }
procedure ApplySystemAcls();
var
  Root: String;
begin
  Root := GetDataDir();
  { Interactive user may write config/state/cache/logs/tools (ProgramData only grants "create" by default). }
  Icacls(Root, '/grant ' + SidInteractive + ':(OI)(CI)M');
  { secrets: no inherited access; SYSTEM + Administrators full, the interactive daemon user read/write. }
  Icacls(Root + '\secrets', '/inheritance:r /grant:r ' + SidSystem + ':(OI)(CI)F ' + SidAdmins + ':(OI)(CI)F ' +
    SidInteractive + ':(OI)(CI)M');
  { updates: only SYSTEM + Administrators may write (installer / updater payloads), Users read. }
  Icacls(Root + '\updates', '/inheritance:r /grant:r ' + SidSystem + ':(OI)(CI)F ' + SidAdmins + ':(OI)(CI)F ' +
    SidUsers + ':(OI)(CI)RX');
  { vpn: WireGuard profiles contain private keys - SYSTEM + Administrators only (driven by the broker). }
  Icacls(Root + '\vpn', '/inheritance:r /grant:r ' + SidSystem + ':(OI)(CI)F ' + SidAdmins + ':(OI)(CI)F');
end;

function BrokerServiceExists(): Boolean;
var
  Code: Integer;
begin
  Result := RunHidden(SysExe('sc.exe'), 'query ' + BrokerService, Code) and (Code <> ErrorServiceDoesNotExist);
end;

procedure StopBrokerService();
var
  Code: Integer;
begin
  if BrokerServiceExists() then
    { net stop waits until the service has stopped (exit 2 = not started). }
    RunHidden(SysExe('net.exe'), 'stop ' + BrokerService, Code);
end;

procedure InstallBrokerService();
var
  Code: Integer;
  BinPath, Problem: String;
begin
  Problem := '';
  BinPath := 'binPath= "\"' + ExpandConstant('{app}\bin\qp-broker.exe') + '\" --service"';
  if BrokerServiceExists() then
  begin
    if not (RunHidden(SysExe('sc.exe'), 'config ' + BrokerService + ' ' + BinPath + ' start= auto', Code) and (Code = 0)) then
      Problem := Format('sc config exit code %d', [Code]);
  end
  else
  begin
    if not (RunHidden(SysExe('sc.exe'), 'create ' + BrokerService + ' ' + BinPath +
      ' start= auto DisplayName= "QouchPotato Broker"', Code) and (Code = 0)) then
      Problem := Format('sc create exit code %d', [Code]);
  end;
  if Problem = '' then
  begin
    RunHidden(SysExe('sc.exe'), 'description ' + BrokerService +
      ' "QouchPotato privileged broker (named pipe, allowlisted operations only)"', Code);
    RunHidden(SysExe('sc.exe'), 'failure ' + BrokerService +
      ' reset= 86400 actions= restart/5000/restart/5000/restart/30000', Code);
    if not (RunHidden(SysExe('sc.exe'), 'start ' + BrokerService, Code) and
      ((Code = 0) or (Code = ErrorServiceAlreadyRunning))) then
      Problem := Format('sc start exit code %d', [Code]);
  end;
  if Problem <> '' then
  begin
    Log('WARNING: ' + Problem);
    SuppressibleMsgBox(FmtMessage(CustomMessage('ServiceWarning'), [Problem]), mbInformation, MB_OK, IDOK);
  end;
end;

procedure RemoveFirewallRule();
var
  Code: Integer;
begin
  RunHidden(SysExe('netsh.exe'), 'advfirewall firewall delete rule name="' + FirewallRule + '"', Code);
  RunHidden(SysExe('netsh.exe'), 'advfirewall firewall delete rule name="' + DiscoveryRule + '"', Code);
end;

procedure AddFirewallRule();
var
  Code: Integer;
begin
  RemoveFirewallRule();
  if not (RunHidden(SysExe('netsh.exe'), 'advfirewall firewall add rule name="' + FirewallRule + '"' +
    ' dir=in action=allow protocol=TCP localport=' + DaemonPort + ' profile=private,domain remoteip=localsubnet' +
    ' program="' + ExpandConstant('{app}\node.exe') + '" enable=yes' +
    ' description="QouchPotato daemon API: mobile remote and Home Assistant (LAN only)"', Code) and (Code = 0)) then
    Log('WARNING: firewall rule could not be added');
  if not (RunHidden(SysExe('netsh.exe'), 'advfirewall firewall add rule name="' + DiscoveryRule + '"' +
    ' dir=in action=allow protocol=UDP localport=5353 profile=private,domain remoteip=localsubnet' +
    ' program="' + ExpandConstant('{app}\node.exe') + '" enable=yes' +
    ' description="QouchPotato discovery: Home Assistant finds this computer (LAN only)"', Code) and (Code = 0)) then
    Log('WARNING: discovery firewall rule could not be added');
end;

procedure RegisterTasks();
var
  Code: Integer;
begin
  TaskRegistered := RunTasksScript('Register', ' -AppDir "' + ExpandConstant('{app}') + '" -Version {#AppVersion}', Code);
  if not TaskRegistered then
  begin
    Log(Format('WARNING: scheduled task registration failed (exit code %d) - continuing without autostart', [Code]));
    SuppressibleMsgBox(FmtMessage(CustomMessage('TaskWarning'), [IntToStr(Code),
      ExpandConstant('{app}\node.exe') + ' ' + ExpandConstant('{app}\packages\daemon\dist\main.js')]),
      mbInformation, MB_OK, IDOK);
  end;
end;

procedure WriteInstallJson();
var
  Json, Extra: String;
begin
  Extra := '';
  if IsAdminInstallMode then
    Extra := '  "service_name": "' + BrokerService + '",' + #13#10;
  Json := '{' + #13#10 +
    '  "schema_version": 1,' + #13#10 +
    '  "mode": "' + ModeName() + '",' + #13#10 +
    '  "data_dir": "' + JsonEscape(GetDataDir()) + '",' + #13#10 +
    '  "install_dir": "' + JsonEscape(ExpandConstant('{app}')) + '",' + #13#10 +
    Extra +
    '  "installer_version": "' + JsonEscape('{#AppVersion}') + '",' + #13#10 +
    '  "installed_at": "' + UtcNowIso() + '"' + #13#10 +
    '}' + #13#10;
  if not SaveStringToFile(ExpandConstant('{app}\install.json'), Json, False) then
    RaiseException('Cannot write ' + ExpandConstant('{app}\install.json'));
  Log('Wrote install.json (mode ' + ModeName() + ', data dir ' + GetDataDir() + ')');
end;

procedure SaveState();
begin
  RegWriteStringValue(StateRoot(), StateKey, 'DataDir', GetDataDir());
  RegWriteStringValue(StateRoot(), StateKey, 'InstallDir', ExpandConstant('{app}'));
  RegWriteStringValue(StateRoot(), StateKey, 'Mode', ModeName());
end;

{ Keeps a copy of this installer for rollback / repair (best effort). }
procedure CopyLastGoodInstaller();
var
  Src, Dest: String;
begin
  Src := ExpandConstant('{srcexe}');
  Dest := GetDataDir() + '\updates\last-good\QouchPotato-Setup-last-good.exe';
  if not FileExists(Src) then
  begin
    Log('last-good copy skipped: ' + Src + ' not readable');
    Exit;
  end;
  if FileCopy(Src, Dest, False) then
    Log('Saved last-good installer to ' + Dest)
  else
    Log('last-good copy skipped: cannot copy ' + Src + ' to ' + Dest);
end;

{ ---------------------------------------------------------------------------------------------------------------- }
{ Event functions                                                                                                  }
{ ---------------------------------------------------------------------------------------------------------------- }

function InitializeSetup(): Boolean;
var
  Requested, PreviousMode: String;
begin
  Result := True;
  Requested := ExpandConstant('{param:DATADIR|}');
  if (Requested <> '') and not IsAbsolutePath(Requested) then
  begin
    SuppressibleMsgBox(FmtMessage(CustomMessage('InvalidDataDir'), [Requested]), mbCriticalError, MB_OK, IDOK);
    Result := False;
    Exit;
  end;
  { An unattended per-user run next to a system-wide installation would shadow it (and look like a revert to
    user mode): refuse it. Interactive users still see the normal mode choice. }
  if WizardSilent and not IsAdminInstallMode and
    RegQueryStringValue(HKEY_LOCAL_MACHINE, StateKey, 'Mode', PreviousMode) and
    (CompareText(PreviousMode, 'system') = 0) then
  begin
    Log('Refusing an unattended per-user install: QouchPotato is installed system-wide (run with /ALLUSERS).');
    SuppressibleMsgBox(CustomMessage('SystemInstallExists'), mbCriticalError, MB_OK, IDOK);
    Result := False;
  end;
end;

{ Upgrade: end the running daemon/updater tasks and stop the broker so files can be replaced. }
function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Code: Integer;
begin
  Result := '';
  if FileExists(TasksScript()) then
  begin
    RunTasksScript('Stop', '', Code);
    Sleep(1500);
  end;
  if IsAdminInstallMode then
    StopBrokerService();
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssInstall then
    AppDirKnown := True;
  if CurStep = ssPostInstall then
  begin
    CreateDataDirs();
    if IsAdminInstallMode then
      ApplySystemAcls();
    WriteInstallJson();
    SaveState();
    if IsAdminInstallMode then
    begin
      InstallBrokerService();
      AddFirewallRule();
    end;
    RegisterTasks();
    CopyLastGoodInstaller();
  end;
end;

{ A directory only counts as QouchPotato data if it has the standard layout (guards /PURGEDATA). }
function LooksLikeDataDir(Dir: String): Boolean;
begin
  Result := (Length(Dir) > 3) and IsAbsolutePath(Dir) and DirExists(Dir + '\state') and DirExists(Dir + '\secrets');
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  Code: Integer;
  DataDir: String;
begin
  if CurUninstallStep = usUninstall then
  begin
    { Before the files are removed: end and remove the tasks, the service and the firewall rule. }
    RunTasksScript('Unregister', '', Code);
    Sleep(1000);
    if IsAdminInstallMode then
    begin
      StopBrokerService();
      if BrokerServiceExists() then
        RunHidden(SysExe('sc.exe'), 'delete ' + BrokerService, Code);
      RemoveFirewallRule();
    end;
  end
  else if CurUninstallStep = usPostUninstall then
  begin
    if not RegQueryStringValue(StateRoot(), StateKey, 'DataDir', DataDir) then
      DataDir := DefaultDataDir();
    if HasSwitch('PURGEDATA') then
    begin
      if LooksLikeDataDir(DataDir) then
      begin
        Log('/PURGEDATA: deleting ' + DataDir);
        DelTree(DataDir, True, True, True);
      end
      else
        Log('/PURGEDATA ignored: ' + DataDir + ' does not look like a QouchPotato data directory');
    end
    else
    begin
      Log('Data directory kept: ' + DataDir);
      if not UninstallSilent then
        MsgBox(FmtMessage(CustomMessage('DataKept'), [DataDir]), mbInformation, MB_OK);
    end;
    RegDeleteKeyIncludingSubkeys(StateRoot(), StateKey);
  end;
end;
