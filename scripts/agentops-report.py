"""Send only aggregate published evaluation results to AgentOps."""
import time, os, html, re, httpx
from urllib.parse import urlsplit
sources = {
    "guestdesk": ("Test scenarios", r"(\d+)\s*/\s*(\d+) Test scenarios passed"),
    "verdict": ("Held-out agreement", r"Held-out agreement (\d+)\s*/\s*(\d+) cases"),
    "ledgerguard": ("Held-out cases", r"(\d+)\s*/\s*(\d+) held-out cases passed"),
    "provenance": (
        "Development cases",
        r"(\d+)\s*/\s*(\d+) Cases passing Current development set",
    ),
}


def url(p):
    return "https://" + p + ".arielmagalso.com/" + ("" if p == "guestdesk" else "evals")


def extract(p, body):
    text = " ".join(
        html.unescape(
            re.sub(
                "<[^>]+>",
                " ",
                re.sub(r"<(script|style)\b.*?</\1>", "", body, flags=re.S | re.I),
            )
        ).split()
    )
    m = re.search(sources[p][1], text, re.I)
    if not m:
        raise ValueError()
    a, b = map(int, m.groups())
    if not 0 <= a <= b or b < 1:
        raise ValueError()
    return a, b



def report(p):
    endpoint=os.environ['AGENTOPS_ENDPOINT'].removesuffix('/events')+'/published'
    dest=urlsplit(endpoint)
    if dest.scheme!='https' and not(dest.scheme=='http' and dest.hostname in ['127.0.0.1','localhost']):raise ValueError()
    start=time.monotonic()
    a=b=None
    status='offline'
    try:
        r=httpx.get(url(p),timeout=10)
        r.raise_for_status()
        status='format_changed'
        a,b=extract(p,r.text)
        status='ok'
    except (httpx.HTTPError,ValueError):
        pass
    data=dict(project=p,status=status,passed=a,total=b,duration=round((time.monotonic()-start)*1000))
    httpx.post(endpoint,headers={'Authorization':'Bearer '+os.environ['AGENTOPS_WRITE_KEY']},json=data,timeout=6,follow_redirects=False).raise_for_status()
    print(p,status,a,b)

if __name__=='__main__':
    report('provenance')
