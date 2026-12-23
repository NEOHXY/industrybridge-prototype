"""Build seed/experts.json from OpenAlex (public, no key).

Run from the repo root:  python seed/tools/fetch_openalex_experts.py [--refresh]
It adds the picks that seed/experts.json does not have yet; --refresh fetches
every row again. Only public OpenAlex fields are used: no emails, no titles
(Dr./Prof.) and no faculty, because OpenAlex does not give them.

EX001-EX008 were picked by hand (Dec 2026) for the demo factory challenge CH001
(solder joint / PCB inspection with machine vision). EX009 on cover the other
problems Malaysian factories post. How they were picked: the 200 most relevant
papers since 2019 per area with a Malaysian author, then the people who appear
most often or as lead author, checked by hand against their papers and topics.
The third value is a search term, or an area in AREAS, used to pick the papers
shown as evidence.
"""
import datetime
import json
import pathlib
import sys
import time
import urllib.error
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
    # Food preservation and packaging
    ("EX009", "A5044842533", "Food preservation and packaging"),
    ("EX010", "A5029843050", "Food preservation and packaging"),
    ("EX011", "A5072607065", "Food preservation and packaging"),
    ("EX012", "A5039312568", "Food preservation and packaging"),
    ("EX013", "A5074590944", "Food preservation and packaging"),
    ("EX014", "A5087045736", "Food preservation and packaging"),
    # Frying and snack processing
    ("EX015", "A5083570134", "Frying and snack processing"),
    ("EX016", "A5057859670", "Frying and snack processing"),
    ("EX017", "A5049649033", "Frying and snack processing"),
    ("EX018", "A5031267473", "Frying and snack processing"),
    ("EX019", "A5001784714", "Frying and snack processing"),
    ("EX020", "A5008787145", "Frying and snack processing"),
    # Food drying
    ("EX021", "A5017477345", "Food drying"),
    ("EX022", "A5064342099", "Food drying"),
    ("EX023", "A5078838379", "Food drying"),
    ("EX024", "A5006200409", "Food drying"),
    ("EX025", "A5042377499", "Food drying"),
    # Cold chain and storage
    ("EX026", "A5084321848", "Cold chain and storage"),
    ("EX027", "A5018189681", "Cold chain and storage"),
    ("EX028", "A5020506961", "Cold chain and storage"),
    ("EX029", "A5011654511", "Cold chain and storage"),
    # Palm oil mill and industrial wastewater
    ("EX030", "A5084009953", "Palm oil mill and industrial wastewater"),
    ("EX031", "A5024001382", "Palm oil mill and industrial wastewater"),
    ("EX032", "A5110295832", "Palm oil mill and industrial wastewater"),
    ("EX033", "A5029389013", "Palm oil mill and industrial wastewater"),
    ("EX034", "A5014567774", "Palm oil mill and industrial wastewater"),
    ("EX035", "A5064119983", "Palm oil mill and industrial wastewater"),
    # Corrosion and pipelines
    ("EX036", "A5037494385", "Corrosion and pipelines"),
    ("EX037", "A5038746643", "Corrosion and pipelines"),
    ("EX038", "A5059259850", "Corrosion and pipelines"),
    ("EX039", "A5043152091", "Corrosion and pipelines"),
    ("EX040", "A5053037527", "Corrosion and pipelines"),
    # Injection moulding and plastics
    ("EX041", "A5051187018", "Injection moulding and plastics"),
    ("EX042", "A5058430635", "Injection moulding and plastics"),
    ("EX043", "A5064865595", "Injection moulding and plastics"),
    ("EX044", "A5054617990", "Injection moulding and plastics"),
    ("EX045", "A5091713941", "Injection moulding and plastics"),
    # Rubber and gloves
    ("EX046", "A5028595716", "Rubber and gloves"),
    ("EX047", "A5084772167", "Rubber and gloves"),
    ("EX048", "A5006838143", "Rubber and gloves"),
    ("EX049", "A5035575380", "Rubber and gloves"),
    ("EX050", "A5057548061", "Rubber and gloves"),
    ("EX051", "A5077384374", "Rubber and gloves"),
    # Factory energy use
    ("EX052", "A5070558220", "Factory energy use"),
    ("EX053", "A5003318164", "Factory energy use"),
    ("EX054", "A5086981252", "Factory energy use"),
    ("EX055", "A5047089767", "Factory energy use"),
    ("EX056", "A5058099705", "Factory energy use"),
    ("EX057", "A5003808034", "Factory energy use"),
    ("EX058", "A5088914363", "Factory energy use"),
    # Machine condition and maintenance
    ("EX059", "A5112747516", "Machine condition and maintenance"),
    ("EX060", "A5079268491", "Machine condition and maintenance"),
    ("EX061", "A5067012031", "Machine condition and maintenance"),
    ("EX062", "A5038836651", "Machine condition and maintenance"),
    ("EX063", "A5060484380", "Machine condition and maintenance"),
    # Visual inspection of parts
    ("EX064", "A5021226854", "Visual inspection of parts"),
    ("EX065", "A5029909446", "Visual inspection of parts"),
    ("EX066", "A5017573135", "Visual inspection of parts"),
    # Halal and food authentication
    ("EX067", "A5034914869", "Halal and food authentication"),
    ("EX068", "A5069448979", "Halal and food authentication"),
    ("EX069", "A5042930786", "Halal and food authentication"),
    ("EX070", "A5024564700", "Halal and food authentication"),
    ("EX071", "A5074158704", "Halal and food authentication"),
    # Welding and machining
    ("EX072", "A5029776815", "Welding and machining"),
    ("EX073", "A5071105709", "Welding and machining"),
    ("EX074", "A5028302380", "Welding and machining"),
    ("EX075", "A5061905125", "Welding and machining"),
    ("EX076", "A5110923966", "Welding and machining"),
    # Production planning and lean
    ("EX077", "A5043411793", "Production planning and lean"),
    ("EX078", "A5075028109", "Production planning and lean"),
    ("EX079", "A5047567279", "Production planning and lean"),
    ("EX080", "A5051894648", "Production planning and lean"),
    ("EX081", "A5029798325", "Production planning and lean"),
    # Mobile robots and automation
    ("EX082", "A5051196219", "Mobile robots and automation"),
    ("EX083", "A5039331012", "Mobile robots and automation"),
    ("EX084", "A5070028461", "Mobile robots and automation"),
    ("EX085", "A5075368650", "Mobile robots and automation"),
    ("EX086", "A5088648599", "Mobile robots and automation"),
    # Chemical process control and safety
    ("EX087", "A5014781539", "Chemical process control and safety"),
    ("EX088", "A5022293004", "Chemical process control and safety"),
    ("EX089", "A5065734436", "Chemical process control and safety"),
    ("EX090", "A5047587966", "Chemical process control and safety"),
    ("EX091", "A5101757436", "Chemical process control and safety"),
    # 3D printing of parts
    ("EX092", "A5022487863", "3D printing of parts"),
    ("EX093", "A5087974869", "3D printing of parts"),
    ("EX094", "A5044855237", "3D printing of parts"),
]

AREAS = {
    "Food preservation and packaging":
        '("shelf life" OR spoilage OR "food packaging" OR "edible coating") AND (food OR fruit OR meat OR fish OR juice)',
    "Frying and snack processing":
        '("deep fat frying" OR "deep frying" OR "deep-fried" OR "frying oil" OR acrylamide OR chips OR crackers) AND (food OR snack OR oil OR potato OR cassava OR fish)',
    "Food drying":
        '(drying OR dried OR dehydration OR dryer) AND (food OR fruit OR rice OR powder OR cocoa)',
    "Cold chain and storage":
        '("cold chain" OR "cold storage" OR refrigeration OR chilled OR "Listeria") AND (temperature OR food OR logistics OR refrigerant OR energy)',
    "Palm oil mill and industrial wastewater":
        '"palm oil mill effluent" OR "industrial wastewater treatment"',
    "Corrosion and pipelines":
        '"corrosion inhibitor" OR "pipeline corrosion" OR "corrosion protection"',
    "Injection moulding and plastics":
        '"injection moulding" OR "injection molding" OR "injection moulded"',
    "Rubber and gloves":
        '"natural rubber latex" OR "nitrile glove" OR "rubber glove" OR "nitrile butadiene rubber"',
    "Factory energy use":
        '("energy audit" OR "energy saving" OR "energy efficiency" OR "energy consumption" OR "waste heat recovery" OR "energy management" OR "chiller" OR "heat integration" OR "induction motor") AND (industrial OR industry OR factory OR boiler OR chiller OR motor OR plant)',
    "Machine condition and maintenance":
        '("fault diagnosis" OR "predictive maintenance" OR "condition monitoring") AND (bearing OR vibration OR machinery OR motor)',
    "Visual inspection of parts":
        '("defect detection" OR "visual inspection" OR "surface defect" OR "optical inspection") AND (deep OR vision OR image)',
    "Halal and food authentication":
        'halal AND (authentication OR detection OR DNA OR gelatin OR adulteration)',
    "Welding and machining":
        '("tool wear" OR "surface roughness" OR "friction stir welding" OR "laser welding") AND (machining OR milling OR welding OR turning)',
    "Production planning and lean":
        '("lean manufacturing" OR "production scheduling" OR "job shop" OR "flow shop" OR "line balancing")',
    "Mobile robots and automation":
        '("mobile robot" OR "automated guided vehicle" OR "robotic arm" OR manipulator) AND (control OR navigation OR industrial)',
    "Chemical process control and safety":
        '("process safety" OR "process control" OR "distillation column" OR "chemical process") AND (plant OR process OR hazard)',
    "3D printing of parts":
        '("additive manufacturing" OR "3D printing" OR "fused deposition modelling" OR "selective laser melting") AND (parts OR mechanical OR parameters)',
}

# OpenAlex's English names -> the names the universities use
NAMES = {
    "National University of Malaysia": "Universiti Kebangsaan Malaysia",
    "University of Technology Malaysia": "Universiti Teknologi Malaysia",
    "University of Malaya": "Universiti Malaya",
    "University of Kuala Lumpur": "Universiti Kuala Lumpur",
    "Tun Hussein Onn University of Malaysia": "Universiti Tun Hussein Onn Malaysia",
    "Sultan Zainal Abidin University": "Universiti Sultan Zainal Abidin",
    "Universiti Teknologi Petronas": "Universiti Teknologi PETRONAS",
    "Universiti Teknologi MARA System": "Universiti Teknologi MARA",
    "University of Nottingham Malaysia Campus": "University of Nottingham Malaysia",
    "Universiti Tunku Abdul Rahman Sungai Long Campus": "Universiti Tunku Abdul Rahman",
}

API = "https://api.openalex.org"
TODAY = datetime.date.today().isoformat()


def get(url):
    req = urllib.request.Request(url, headers={"User-Agent": "industrybridge-seed/1.0"})
    for wait in (2, 5, 15, 30, None):
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            if e.code != 429 or wait is None:   # 429 = too many requests: wait, then ask again
                raise
            time.sleep(wait)


def workplace(author):
    """The Malaysian university (or public research board) on their newest papers, longest first."""
    my = [x for x in author.get("affiliations") or [] if x["institution"].get("country_code") == "MY" and x["years"]]
    my.sort(key=lambda x: (x["institution"].get("type") == "facility", -max(x["years"]), -len(x["years"])))
    name = my[0]["institution"]["display_name"] if my else None
    return NAMES.get(name, name)


def papers(aid, term):
    """Up to 4 papers on the topic: the 3 most cited and the newest."""
    base = {"select": "id,doi,title,publication_year,cited_by_count,primary_location"}
    if term not in AREAS:
        return get(f"{API}/works?" + urllib.parse.urlencode({**base, "filter": f"author.id:{aid},from_publication_date:2018-01-01",
                   "search": term, "sort": "cited_by_count:desc", "per_page": 3}))["results"]
    base["filter"] = (f"author.id:{aid},from_publication_date:2018-01-01,is_retracted:false,type:article|review,"
                      f"title_and_abstract.search:{AREAS[term]}")
    top = get(f"{API}/works?" + urllib.parse.urlencode({**base, "sort": "cited_by_count:desc", "per_page": 3}))["results"]
    new = get(f"{API}/works?" + urllib.parse.urlencode({**base, "sort": "publication_date:desc", "per_page": 3}))["results"]
    seen = {w["id"] for w in top}
    return top + [w for w in new if w["id"] not in seen and w["title"]][:1]


def main():
    path = pathlib.Path(__file__).resolve().parent.parent / "experts.json"
    old = json.loads(path.read_text(encoding="utf-8")) if path.exists() and "--refresh" not in sys.argv else {}
    experts, pubs = old.get("experts", []), old.get("publications", [])
    done = {e["code"] for e in experts}
    for code, aid, term in PICKS:
        if code in done:
            continue
        time.sleep(0.15)
        a = get(f"{API}/authors/{aid}")
        experts.append({
            "code": code,
            "name": " ".join(w.title() if w.isupper() and len(w) > 4 else w for w in a["display_name"].replace("\u2010", "-").split()),
            "title": None,
            "university": workplace(a),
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
        for w in papers(aid, term):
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
        "_about": "Real researchers from OpenAlex (public data, CC0). Last fetched "
                  f"{TODAY} by seed/tools/fetch_openalex_experts.py. Shortlist and "
                  "profile view only: never invite, email or make bids for them in "
                  "the demo (they have not opted in).",
        "experts": experts,
        "publications": pubs,
    }
    path.write_text(json.dumps(out, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"wrote {path}: {len(experts)} experts, {len(pubs)} publications")


if __name__ == "__main__":
    main()
