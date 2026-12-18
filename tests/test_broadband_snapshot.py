from datetime import date

import h3

from coverage_data import load, build


def test_residential_cells_are_current_and_consistent():
    homes = load("properties.json")
    saved = load("data/coverage.json")
    archive = load("data/ispmap_top_deals.json")
    assert saved == build(homes, archive, saved)
    for key in ("isp_date","fiber_date","fcc_date"):
        if saved.get(key):
            assert date.fromisoformat(saved[key]) <= date.today()
    for key, values in saved["lookup"].items():
        hex_id, address, city, zipcode, lat, lng = values
        assert h3.get_resolution(hex_id) == 8
        if lat:
            assert h3.latlng_to_cell(lat, lng, 8) == hex_id
        else:
            assert archive["listings"][key]["location_method"]
    for table in ("isp","fcc","block_fcc"):
        for rows in saved.get(table, {}).values():
            for name,tech,down,up in rows:
                assert name and tech
                assert all(v is None or v > 0 for v in [down,up])
    for table, meta_key in (("fcc","fcc_locs"), ("block_fcc","block_fcc_locs")):
        rows_map = saved.get(table, {})
        meta_map = saved.get(meta_key, {})
        assert set(rows_map) == set(meta_map)
        for key, meta in meta_map.items():
            total, served, any_fiber = meta[0], meta[1], meta[2]
            assert total > 0 and len(served) == len(rows_map[key])
            assert 0 <= any_fiber <= total and all(0 <= s <= total for s in served)
    assert all(names and all(isinstance(name,str) and name for name in names)
               for names in saved["fiber"].values())
