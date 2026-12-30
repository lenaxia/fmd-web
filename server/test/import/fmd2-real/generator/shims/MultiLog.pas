{ Shim for the MultiLog package: SQLiteData.pas only calls
  Logger.SendCallStack on an sqlite error. Errors go to stderr and make
  the generator exit non-zero, so a bad write never yields a fixture. }
unit MultiLog;

{$mode objfpc}{$H+}

interface

type
  TLogger = class
  public
    procedure SendCallStack(const AText: String);
  end;

var
  Logger: TLogger;

implementation

procedure TLogger.SendCallStack(const AText: String);
begin
  WriteLn(StdErr, 'sqlite error: ', AText);
  Halt(3);
end;

initialization
  Logger := TLogger.Create;
finalization
  Logger.Free;
end.
