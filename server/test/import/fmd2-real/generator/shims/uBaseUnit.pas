{ The parts of FMD2's baseunits/uBaseUnit.pas the data writers use, copied
  VERBATIM (the full unit pulls in the LCL, Synapse and VirtualTrees):
    - EncryptKey / EncryptString / DecryptString  (uBaseUnit.pas:1557-1589)
    - MergeCaseInsensitive (both overloads)         (uBaseUnit.pas:1438-1472)
  Compiled against the real DCPcrypt (the package FMD2 builds with,
  scripts/install_submodules.bat / README.md). }
unit uBaseUnit;

{$mode objfpc}{$H+}

interface

uses
  Classes, SysUtils, DCPrijndael, DCPsha512;

function EncryptString(const s:String):String;
function DecryptString(const s:String):String;

function MergeCaseInsensitive(Strs: array of String): String; overload;
function MergeCaseInsensitive(Strs: array of TStrings): String; overload;

implementation

const
  EncryptKey='B74945FB50E84FD58BF9FEAB8E4BEA6B';

function MergeCaseInsensitive(Strs: array of String): String;
var
  s: TStringList;
  i: Integer;
begin
  if Length(Strs) = 0 then Exit;
  s := TStringList.Create;
  try
    s.CaseSensitive := False;
    s.Duplicates := dupIgnore;
    s.Sorted := True;
    for i := Low(Strs) to High(Strs) do
      s.AddText(Strs[i]);
    Result := s.Text;
  finally
    s.Free;
  end;
end;

function MergeCaseInsensitive(Strs: array of TStrings): String;
var
  s: TStringList;
  i: Integer;
begin
  if Length(Strs) = 0 then Exit;
  s := TStringList.Create;
  try
    s.CaseSensitive := False;
    s.sorted := True;
    s.Duplicates := dupIgnore;
    for i := Low(Strs) to High(Strs) do
      s.AddText(Strs[i].Text);
    Result := s.Text;
  finally
    s.Free;
  end;
end;

function EncryptString(const s: String): String;
var
  aes: TDCP_rijndael;
begin
  result:='';
  if s='' then exit;
  aes:=TDCP_rijndael.Create(nil);
  try
     aes.InitStr(EncryptKey,TDCP_sha512);
     Result:=aes.EncryptString(s);
  finally
    aes.burn;
    aes.free;
  end;
end;

function DecryptString(const s: String): String;
var
  aes: TDCP_rijndael;
begin
  result:='';
  if s='' then exit;
  aes:=TDCP_rijndael.Create(nil);
  try
     aes.InitStr(EncryptKey,TDCP_sha512);
     result:=aes.DecryptString(s);
  finally
    aes.burn;
    aes.free;
  end;
end;

end.
