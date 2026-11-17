#!/usr/bin/env python3
"""Temporary, Mac-only mDNS entry for the MA VM's Spotify pairing endpoint.

No credentials are read. Only Spotify's public getInfo endpoint is inspected.
Stops after ten minutes or Ctrl-C; child advertisements are always removed.
"""
import json
import signal
import subprocess
import time
import urllib.request

DISCOVER = '''import json,time
from zeroconf import Zeroconf,ServiceBrowser
z=Zeroconf(); rows=[]
class Listener:
 def add_service(self,z,t,n):
  i=z.get_service_info(t,n)
  if i: rows.append({"name":n,"port":i.port,"path":i.properties.get(b"CPath",b"").decode()})
 def update_service(self,*a): pass
 def remove_service(self,*a): pass
b=ServiceBrowser(z,"_spotify-connect._tcp.local.",Listener())
time.sleep(2)
print(json.dumps(rows)); z.close()
'''

def stop(proc):
    if proc and proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(timeout=3)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()


def interrupted(_signum, _frame):
    raise KeyboardInterrupt


if __name__ == '__main__':
    signal.signal(signal.SIGTERM, interrupted)
    registered = {}
    print('Watching for MA Spotify pairing for 10 minutes. Mac-only discovery; no LAN exposure.', flush=True)
    try:
        deadline = time.monotonic() + 600
        while time.monotonic() < deadline:
            active = {}
            try:
                result = subprocess.run(
                    ['docker', '--context', 'colima-booth-ma', 'exec',
                     'booth-music-assistant', 'python', '-c', DISCOVER],
                    capture_output=True, text=True, timeout=12, check=True)
                for service in json.loads(result.stdout):
                    port, path = service['port'], service['path']
                    if path != '/zc' or not isinstance(port, int) or not 1 <= port <= 65535:
                        continue
                    try:
                        with urllib.request.urlopen(
                            f'http://127.0.0.1:{port}/zc?action=getInfo', timeout=2) as response:
                            info = json.load(response)
                    except (OSError, ValueError):
                        continue
                    if info.get('remoteName') != 'Music Assistant Pairing':
                        continue
                    name = service['name'].removesuffix('._spotify-connect._tcp.local.')
                    active[(name, port)] = service
            except (subprocess.SubprocessError, ValueError, KeyError):
                print('Discovery unavailable; retrying.', flush=True)
            for key in list(registered):
                if key not in active:
                    stop(registered.pop(key))
                    print('Removed expired pairing entry.', flush=True)
            for (name, port), service in active.items():
                if (name, port) in registered:
                    continue
                proc = subprocess.Popen(
                    ['/usr/bin/dns-sd', '-lo', '-P', name, '_spotify-connect._tcp',
                     'local.', str(port), 'booth-ma-pairing.local.', '127.0.0.1',
                     'CPath=/zc', 'VERSION=1.0', 'Stack=SP'],
                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                registered[(name, port)] = proc
                print(f'Mac-only Music Assistant Pairing entry active (port {port}).', flush=True)
            time.sleep(3)
    except KeyboardInterrupt:
        pass
    finally:
        for proc in registered.values():
            stop(proc)
        print('Pairing discovery stopped; temporary entries removed.', flush=True)
