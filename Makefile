# Constants
CLAB = clab-frr-srv6
LOG_FILE = setup.log

# Functions
define log
    echo "[$(shell date '+%Y-%m-%d %H:%M:%S')] $1" >> $(LOG_FILE)
endef

define exec_vtysh
	docker exec -it clab-frr-srv6-$1 vtysh
endef

define exec_shell
	docker exec -it clab-frr-srv6-$1 bash
endef

# ContainerLAB life cycle
.PHONY: initialize-log
initialize-log:
	@echo -n "" > $(LOG_FILE)

.PHONY: lab
lab: initialize-log
	@$(call log,Deploying ContainerLAB topology...)
	@sudo clab deploy --topo lab.yml >> $(LOG_FILE) 2>&1
	@sleep 5
	@$(call log,ContainerLAB topology successfully deployed.)

.PHONY: configure
configure: lab
	@$(call log,Starting configuration...)
	@echo "Configuration complete. Check 'setup.log' for detailed output."

all: configure

.PHONY: clean
clean: initialize-log
	@$(call log,Cleaning up...)
	@sudo clab destroy --cleanup --topo lab.yml >> $(LOG_FILE) 2>&1
	@$(call log,Cleaning complete.)
	@echo "Cleaning complete. Check 'setup.log' for detailed output."

# Interacting with ContainerLAB components
.PHONY: inspect
inspect:
	@sudo clab inspect --topo lab.yml

.PHONY: p1 p2 p3 p4 p5 p6 pe11 pe12 bdr13 rr14
p1 p2 p3 p4 p5 p6 pe11 pe12 bdr13 rr14:
	$(call exec_vtysh,$(subst -,_,$@))

.PHONY: c1 c2 c3
c1 c2 c3:
	$(call exec_shell,$(subst -,_,$@))

# BGP-LS / TED
GOBGP = docker exec $(CLAB)-gobgp /usr/local/bin/gobgp

.PHONY: gobgp-neighbor ted ted-json ted-report ted-dot
gobgp-neighbor:
	@$(GOBGP) neighbor

ted:
	@$(GOBGP) global rib -a ls

ted-json:
	@$(GOBGP) global rib -a ls -j

ted-report:
	@python3 scripts/ted_report.py

ted-dot:
	@python3 scripts/ted_report.py --dot ted.dot > /dev/null && echo "wrote ted.dot"
	@if command -v dot >/dev/null; then dot -Tpng ted.dot -o ted.png && echo "wrote ted.png"; \
	else echo "graphviz not installed: sudo apt-get install -y graphviz (or brew install graphviz), then: dot -Tpng ted.dot -o ted.png"; fi

# BMP pipeline (gobmp -> kafka -> clickhouse -> grafana)
.PHONY: bmp ch kafka-ui
bmp:
	@for n in rr14 pe11 pe12 bdr13; do echo "== $$n"; docker exec $(CLAB)-$$n vtysh -c "show bmp" | grep -E ":5000 "; done

ch:
	docker exec -it $(CLAB)-clickhouse clickhouse-client --database bmp

kafka-ui:
	@echo "Kafka UI: http://localhost:9000   Grafana: http://localhost:3000 (dashboard 'SRv6 — BGP / BMP')"
