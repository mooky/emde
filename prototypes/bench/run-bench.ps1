param([string]$Exe,[string]$File,[int]$Runs=5,[string]$Udf="",[switch]$FreshUdf)
# Launch, wait for ready, idle 4s, sample process-tree memory, wait for typing results.
$res=@()
for($i=1;$i -le $Runs;$i++){
  $out="$env:TEMP\bench-$([guid]::NewGuid().ToString('N')).txt"
  $args=@($File,'--bench',$out)
  if($Udf){ $u=$Udf; if($FreshUdf){ $u="$Udf-$i"; if(Test-Path $u){Remove-Item $u -Recurse -Force} }; $args+=@('--udf',$u) }
  $p=Start-Process $Exe -ArgumentList ($args|%{"`"$_`""}) -PassThru
  $t=0; while(-not ((Test-Path $out) -and (Select-String -Path $out -Pattern ready_ms -Quiet)) -and $t -lt 30000){Start-Sleep -Milliseconds 50;$t+=50}
  Start-Sleep -Seconds 4
  $all=Get-CimInstance Win32_Process | select ProcessId,ParentProcessId
  $ids=@($p.Id); $grow=$true; while($grow){$grow=$false; foreach($a in $all){ if($ids -contains $a.ParentProcessId -and $ids -notcontains $a.ProcessId){$ids+=$a.ProcessId;$grow=$true}}}
  $ps=Get-Process -Id $ids -ErrorAction SilentlyContinue
  $ws=($ps|Measure WorkingSet64 -Sum).Sum/1MB; $pv=($ps|Measure PrivateMemorySize64 -Sum).Sum/1MB
  $t=0; while(-not (Select-String -Path $out -Pattern '^done' -Quiet) -and $t -lt 30000){Start-Sleep -Milliseconds 100;$t+=100}
  $txt=Get-Content $out
  $ready=[double](($txt|?{$_ -like 'ready_ms=*'}) -replace 'ready_ms=','')
  $ty=($txt|?{$_ -like 'typing_ms*'})
  $res+=[pscustomobject]@{Run=$i;ReadyMs=$ready;Procs=$ids.Count;WS_MB=[math]::Round($ws,1);Private_MB=[math]::Round($pv,1);Typing=$ty}
  Start-Sleep -Milliseconds 500; Get-Process -Id $ids -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  Remove-Item $out -ErrorAction SilentlyContinue; Start-Sleep -Seconds 1
}
$res | ft -AutoSize | Out-String -Width 200
