override APP := dist/Cindy Status Swift.app
TARGET := $(shell uname -m)-apple-macosx$(shell plutil -extract LSMinimumSystemVersion raw native/Info.plist)
SOURCES := $(wildcard native/*.swift native/status/*.swift)
RESOURCES := assets/icon.icns assets/logos.json assets/services.json LICENSE NOTICE docs/UPSTREAM.md docs/ANTIGRAVITY.md

.PHONY: build run test smoke clean

build: .build/CindyStatus
	plutil -lint native/Info.plist
	mkdir -p dist
	rm -rf "$(APP)"
	mkdir -p "$(APP)/Contents/MacOS" "$(APP)/Contents/Resources"
	cp native/Info.plist "$(APP)/Contents/"
	cp $< "$(APP)/Contents/MacOS/"
	cp $(RESOURCES) "$(APP)/Contents/Resources/"
	codesign --force --sign - "$(APP)"
	codesign --verify --deep --strict "$(APP)"

.build/CindyStatus: $(SOURCES) native/Info.plist Makefile
	mkdir -p .build
	xcrun swiftc -target $(TARGET) -O $(SOURCES) -o $@

run: build
	open "$(APP)"

test:
	bash scripts/test-swift.sh

smoke: build
	"$(APP)/Contents/MacOS/CindyStatus" --smoke-test

clean:
	rm -rf .build "$(APP)"
