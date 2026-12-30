{ The published (streamed) shape of FMD2's per-website settings, copied
  from baseunits/WebsiteModulesSettings.pas:11-88 and the account class of
  baseunits/WebsiteModules.pas:84-99. Only the THTTPQueue side effects of
  the Enabled / MaxConnectionLimit setters are dropped (they touch the
  live connection queue, never the stream). TJSONStreamer streams exactly
  these published properties, defaults included, as FMD2 does. }
unit WebsiteModulesData;

{$mode objfpc}{$H+}

interface

uses
  Classes, SysUtils;

type
    TProxyType = (ptDefault, ptDirect, ptHTTP, ptSOCKS4, ptSOCKS5);

  TProxySettings = class
  private
    FProxyHost: String;
    FProxyPassword: String;
    FProxyPort: String;
    FProxyType: TProxyType;
    FProxyUsername: String;
  published
    property ProxyType: TProxyType read FProxyType write FProxyType default ptDefault;
    property ProxyHost: String read FProxyHost write FProxyHost;
    property ProxyPort: String read FProxyPort write FProxyPort;
    property ProxyUsername: String read FProxyUsername write FProxyUsername;
    property ProxyPassword: String read FProxyPassword write FProxyPassword;
  end;

  THTTPSettings = class
  private
    FCookies: String;
    FProxy: TProxySettings;
    FUserAgent: String;
  public
    constructor Create;
    destructor Destroy; override;
  published
    property Cookies: String read FCookies write FCookies;
    property UserAgent: String read FUserAgent write FUserAgent;
    property Proxy: TProxySettings read FProxy write FProxy;
  end;

  TOverrideSettings = class
  private
    FSaveToPath: String;
  published
    property SaveToPath: String read FSaveToPath write FSaveToPath;
  end;

  TWebsiteModuleSettings = class
  private
    FEnabled: Boolean;
    FHTTP: THTTPSettings;
    FOverrideSettings: TOverrideSettings;
    FMaxConnectionLimit: Integer;
    FMaxTaskLimit: Integer;
    FMaxThreadPerTaskLimit: Integer;
    FUpdateListDirectoryPageNumber: Integer;
    FUpdateListNumberOfThread: Integer;
  public
    constructor Create;
    destructor Destroy; override;
  published
    property Enabled: Boolean read FEnabled write FEnabled default False;
    property MaxTaskLimit: Integer read FMaxTaskLimit write FMaxTaskLimit default 0;
    property MaxThreadPerTaskLimit: Integer read FMaxThreadPerTaskLimit write FMaxThreadPerTaskLimit default 0;
    property MaxConnectionLimit: Integer read FMaxConnectionLimit write FMaxConnectionLimit default 0;
    property UpdateListNumberOfThread: Integer read FUpdateListNumberOfThread write FUpdateListNumberOfThread default 0;
    property UpdateListDirectoryPageNumber: Integer read FUpdateListDirectoryPageNumber write FUpdateListDirectoryPageNumber default 0;
    property HTTP: THTTPSettings read FHTTP write FHTTP;
    property OverrideSettings: TOverrideSettings read FOverrideSettings write FOverrideSettings;
  end;

  TAccountStatus = (asUnknown, asChecking, asValid, asInvalid);

  TWebsiteModuleAccount = class
  private
    FEnabled: Boolean;
    FStatus: TAccountStatus;
    FUsername,
    FPassword,
    FCookies: String;
  published
    property Enabled: Boolean read FEnabled write FEnabled;
    property Username: String read FUsername write FUsername;
    property Password: String read FPassword write FPassword;
    property Status: TAccountStatus read FStatus write FStatus;
    property Cookies: String read FCookies write FCookies;
  end;

implementation

constructor THTTPSettings.Create;
begin
  Proxy:=TProxySettings.Create;
end;

destructor THTTPSettings.Destroy;
begin
  Proxy.Free;
  inherited Destroy;
end;

constructor TWebsiteModuleSettings.Create;
begin
  HTTP:=THTTPSettings.Create;
  OverrideSettings:=TOverrideSettings.Create;
  FEnabled := False;
end;

destructor TWebsiteModuleSettings.Destroy;
begin
  HTTP.Free;
  OverrideSettings.Free;
  inherited Destroy;
end;

end.
