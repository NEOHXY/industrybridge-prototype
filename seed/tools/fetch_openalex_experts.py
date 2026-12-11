"""Build seed/experts.json from OpenAlex (public, no key).

Run from the repo root:  python seed/tools/fetch_openalex_experts.py
It rewrites seed/experts.json. Only public OpenAlex fields are used: no emails,
no titles (Dr./Prof.) and no faculty, because OpenAlex does not give them.

Each expert was picked by hand (Dec 2026) because their OpenAlex works match the
demo factory challenge CH001 (solder joint / PCB inspection with machine vision).
`search` is the term used to pick the 2-3 publications shown as evidence.
"""
import datetime
import json
import pathlib
import urllib.parse
import urllib.request

PICKS = [
    # code,   OpenAlex author id, search term for evidence papers
    ("EX001", "A5077500785", "defect detection"),       # USM, PCB defect detection survey
    ("EX002", "A5051600341", "defect"),                 # UTeM, PCB defect detection review
    ("EX003", "A5027114476", "defect detection"),       # UTeM, vision defect detection
    ("EX004", "A5062857962", "defect"),                 # UTeM, CNN defect identification
    ("EX005", "A5022631250", "solder joint"),           # UKM, solder joints / packaging
    ("EX006", "A5045818454", "solder"),                 # UniMAP, lead-free solder joints
    ("EX007", "A5064393366", "monitoring"),             # UTHM, machine monitoring, IoT vision
    ("EX008", "A5076753547", "object detection"),       # Heriot-Watt Malaysia, object detection
]

API = "https://api.openalex.org"
TODAY = datetime.date.today().isoformat()


def get(url):
    req = urllib.request.Request(url, headers={"User-Agent": "industrybridge-seed/1.0"})
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.load(r)


def main():
    experts, pubs = [], []
    for code, aid, term in PICKS:
        a = get(f"{API}/authors/{aid}")
        insts = a.get("last_known_institutions") or []
        my = [i["display_name"] for i in insts if i.get("country_code") == "MY"]
        experts.append({
            "code": code,
            "name": a["display_name"],
            "title": None,
            "university": my[0] if my else (insts[0]["display_name"] if insts else None),
            "faculty": None,
            "department": None,
            "fields": [t["display_name"] for t in (a.get("topics") or [])[:5]],
            "email": None,
            "profile_url": f"https://openalex.org/{aid}",
            "openalex_id": aid,
            "h_index": a["summary_stats"]["h_index"],
            "citations": a["cited_by_count"],
            "works_count": a["works_count"],
            "students_supervised": None,
            "industry_grants": None,
            "claimed_by": None,
            "open_to_industry": None,
            "hidden": False,
            "source": "OpenAlex",
            "last_crawled": TODAY,
            "is_demo": True,
            "_source_url": f"{API}/authors/{aid}",
            "_real_person": True,
        })
        q = urllib.parse.urlencode({
            "filter": f"author.id:{aid},from_publication_date:2018-01-01",
            "search": term,
            "sort": "cited_by_count:desc",
            "per_page": 3,
            "select": "id,doi,title,publication_year,cited_by_count,primary_location",
        })
        for w in get(f"{API}/works?{q}")["results"]:
            src = ((w.get("primary_location") or {}).get("source") or {})
            pubs.append({
                "expert_ref": code,
                "title": w["title"],
                "year": w["publication_year"],
                "venue": src.get("display_name"),
                "citations": w["cited_by_count"],
                "doi": w["doi"],
                "is_demo": True,
                "_source_url": w["id"],
            })
    out = {
        "_about": "Real researchers from OpenAlex (public data, CC0). Fetched "
                  f"{TODAY} by seed/tools/fetch_openalex_experts.py. Shortlist and "
                  "profile view only: never invite, email or make bids for them in "
                  "the demo (they have not opted in).",
        "experts": experts,
        "publications": pubs,
    }
    path = pathlib.Path(__file__).resolve().parent.parent / "experts.json"
    path.write_text(json.dumps(out, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"wrote {path}: {len(experts)} experts, {len(pubs)} publications")


if __name__ == "__main__":
    main()
